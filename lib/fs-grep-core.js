/**
 * grep 的执行核心（issue #1343 评审补修）
 *
 * 由 lib/fs-tool.js 的 grep() 原样搬来（遍历 + 读文件 + 匹配 + 汇总），语义一条未改：
 *   - matchCount 是**全量**命中数（每个命中行 push 一条 result），matches 只截到 limits.maxMatches
 *   - 命中数超限或扫描条目被截断时显式标 truncated: true
 *   - stats.size > limits.maxFileSize 的文件跳过；读取失败的文件静默跳过
 *   - 目录遍历只按 Dirent.isFile() / isDirectory() 判定，不跟随符号链接
 *   - 目标不存在时 fs.promises.stat 抛裸 ENOENT（沿用技能版 statSync 的文案）
 *
 * 单独成文件的原因：lib/fs-grep-worker.js 要在 worker_threads 里 import 它，
 * 不能把 lib/fs-tool.js 的整棵依赖树（sandbox-fs / paths）一起拖进 worker。
 * 路径校验仍只在主进程做（resolveSandboxPath 的唯一权威是 lib/sandbox-fs.js），
 * 这里只接受已解析好的绝对路径 targetPath。
 *
 * 与技能版的唯一差异（评审非阻塞 1）：file_pattern 的 glob → 正则现在会先转义
 * 除 `*` / `?` 之外的正则元字符，`*.txt` 不再能匹配 `axtxt`。
 */

import fs from 'fs';
import path from 'path';

/** glob → RegExp：先转义 `*` / `?` 之外的正则元字符，再把 `*`→`.*`、`?`→`.`。 */
function globToRegExp(glob) {
  const escaped = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`);
}

/**
 * @param {object} options
 * @param {string} options.targetPath - 主进程 resolveSandboxPath 已校验的绝对路径
 * @param {object} options.params - grep 工具参数（pattern / file_pattern / use_regex / ignore_case）
 * @param {object} options.limits - { maxFileSize, maxScanEntries, maxMatches }
 * @returns {Promise<object>} 与技能版 grep 同形状的结果对象
 */
export async function grepInTarget({ targetPath, params, limits }) {
  const {
    pattern,
    file_pattern = '*',
    use_regex = false,
    ignore_case = true,
  } = params;

  const results = [];

  let matchFunction;
  if (use_regex) {
    matchFunction = (line) => {
      const matches = [...line.matchAll(new RegExp(pattern, ignore_case ? 'gi' : 'g'))];
      return matches.length > 0 ? matches.map(m => m[0]) : null;
    };
  } else {
    const searchStr = ignore_case ? pattern.toLowerCase() : pattern;
    matchFunction = (line) => {
      const lineToCheck = ignore_case ? line.toLowerCase() : line;
      if (lineToCheck.includes(searchStr)) {
        return [pattern];
      }
      return null;
    };
  }

  const fileRegex = globToRegExp(file_pattern);
  const scanned = { count: 0, truncated: false };

  async function searchFile(filePath) {
    try {
      const stats = await fs.promises.stat(filePath);
      if (stats.size > limits.maxFileSize) return;

      const content = await fs.promises.readFile(filePath, 'utf-8');
      const lines = content.split('\n');

      lines.forEach((line, index) => {
        const matches = matchFunction(line);
        if (matches) {
          results.push({
            file: filePath,
            line: index + 1,
            content: line.trim().substring(0, 200),
            matches: matches,
          });
        }
      });
    } catch (e) {
      // Skip files that can't be read
    }
  }

  async function walkDirectory(dir) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      if (scanned.count >= limits.maxScanEntries) {
        scanned.truncated = true;
        return;
      }
      scanned.count += 1;

      const itemPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        await walkDirectory(itemPath);
      } else if (entry.isFile() && fileRegex.test(entry.name)) {
        await searchFile(itemPath);
      }
    }
  }

  // 不存在的路径：沿用技能版现状（statSync 抛裸 ENOENT），不改文案；
  // 在 worker 里抛出后由 fs-grep-worker.js 原样回传 message.error。
  const rootStats = await fs.promises.stat(targetPath);
  if (rootStats.isDirectory()) {
    await walkDirectory(targetPath);
  } else {
    await searchFile(targetPath);
  }

  const result = {
    path: targetPath,
    pattern: pattern,
    useRegex: use_regex,
    ignoreCase: ignore_case,
    filePattern: file_pattern,
    matchCount: results.length,
    matches: results.slice(0, limits.maxMatches),
  };
  if (results.length > limits.maxMatches || scanned.truncated) {
    result.truncated = true;
  }
  return result;
}

export default { grepInTarget };
