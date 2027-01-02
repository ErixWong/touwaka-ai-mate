/**
 * FS 内置工具（issue #1343）
 *
 * 由 data/skills/fs 技能提升为进程内内置工具：不再起子进程，直接在本模块里
 * 用 fs.promises 完成同样的 8 个操作（read_file / list_files / grep /
 * write_file / replace_in_file / edit_lines / action / info）。
 *
 * 路径边界（D3）：根由 context 推出（任务工作区优先，否则用户默认工作区），
 * 每个路径参数都过 lib/sandbox-fs.js 的 resolveSandboxPath，越界文案沿用
 * 技能时代的 'Path not allowed in sandbox: ...'。
 *
 * 语义等价要求（D8）：错误文案、结果形状、matchCount 全量口径、grep 对不存在
 * 路径抛裸 ENOENT、目录遍历只按 Dirent 判定（不跟随符号链接）均与技能版一致；
 * 仅把同步 IO 改为异步，并保留 info 的 hash 流式计算。
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { resolveSandboxPath } from './sandbox-fs.js';
import { getDefaultWorkspaceAbsolutePath } from './paths.js';

/**
 * 可注入的上限（默认值即技能时代的取值）；测试可传更小的值而不必造大文件。
 */
export const FS_TOOL_LIMITS = Object.freeze({
  maxFileSize: 50 * 1024 * 1024,
  maxDataUrlSize: 10 * 1024 * 1024,
  maxScanEntries: 2000,
  maxMatches: 200,
  readTimeoutMs: 30000,
});

/** 读/搜索类工具加超时；写类工具不加（进程内无法真正中断 in-flight 写操作）。 */
const TIMEOUT_TOOLS = new Set(['read_file', 'list_files', 'grep', 'info']);

export const FS_TOOL_NAMES = new Set([
  'info',
  'read_file',
  'list_files',
  'grep',
  'write_file',
  'replace_in_file',
  'edit_lines',
  'action',
]);

const NO_ROOT_ERROR = 'No workspace directory available for this session';

/**
 * 由 context 推出工作区根（口径与 skill-loader 注入的 WORKING_DIRECTORY 一致）。
 * @returns {string|null} 绝对根路径，或 null（无根 ⇒ 拒绝执行）
 */
function resolveRoot(context) {
  const taskRoot = context?.taskContext?.absolute_workspace_path;
  if (taskRoot && path.isAbsolute(taskRoot)) {
    return taskRoot;
  }
  if (context?.userId) {
    return getDefaultWorkspaceAbsolutePath(context.userId);
  }
  return null;
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function getMimeType(ext) {
  const mimeTypes = {
    // 文本
    'txt': 'text/plain',
    'md': 'text/markdown',
    'json': 'application/json',
    'xml': 'application/xml',
    'html': 'text/html',
    'css': 'text/css',
    'csv': 'text/csv',
    // 代码
    'js': 'application/javascript',
    'ts': 'application/typescript',
    'py': 'text/x-python',
    'java': 'text/x-java-source',
    'c': 'text/x-c',
    'cpp': 'text/x-c++src',
    'h': 'text/x-c',
    'hpp': 'text/x-c++hdr',
    'cs': 'text/x-csharp',
    'go': 'text/x-go',
    'rs': 'text/x-rust',
    'rb': 'text/x-ruby',
    'php': 'text/x-php',
    'sh': 'text/x-sh',
    'bat': 'text/x-bat',
    'ps1': 'text/x-powershell',
    // 配置
    'yaml': 'application/x-yaml',
    'yml': 'application/x-yaml',
    'toml': 'application/x-toml',
    'ini': 'text/x-ini',
    'env': 'text/x-env',
    // 文档
    'pdf': 'application/pdf',
    'doc': 'application/msword',
    'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'xls': 'application/vnd.ms-excel',
    'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'ppt': 'application/vnd.ms-powerpoint',
    'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    // 图片
    'png': 'image/png',
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'gif': 'image/gif',
    'svg': 'image/svg+xml',
    'webp': 'image/webp',
    'ico': 'image/x-icon',
    'bmp': 'image/bmp',
    // 音视频
    'mp3': 'audio/mpeg',
    'wav': 'audio/wav',
    'mp4': 'video/mp4',
    'webm': 'video/webm',
    'avi': 'video/x-msvideo',
    // 压缩
    'zip': 'application/zip',
    'tar': 'application/x-tar',
    'gz': 'application/gzip',
    'rar': 'application/x-rar-compressed',
    '7z': 'application/x-7z-compressed',
    // 数据
    'sql': 'application/x-sql',
    'db': 'application/x-sqlite3',
    'sqlite': 'application/x-sqlite3',
  };

  return mimeTypes[ext] || 'application/octet-stream';
}

function isTextFile(ext, size) {
  const textExtensions = [
    'txt', 'md', 'json', 'xml', 'html', 'htm', 'css', 'csv',
    'js', 'ts', 'jsx', 'tsx', 'vue', 'svelte',
    'py', 'java', 'c', 'cpp', 'h', 'hpp', 'cs', 'go', 'rs', 'rb', 'php',
    'sh', 'bash', 'zsh', 'bat', 'cmd', 'ps1', 'psm1',
    'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'gitignore',
    'sql', 'prisma', 'graphql', 'gql',
    'log', 'lock', 'sum', 'mod',
    'markdown', 'rst', 'adoc', 'tex',
    'svg', 'mmd', 'mermaid',
    'dockerfile', 'makefile', 'rakefile', 'gemfile',
    'license', 'readme', 'changelog', 'authors', 'contributors',
  ];

  if (textExtensions.includes(ext)) {
    return true;
  }

  // 无扩展名的小文件可能是文本
  if (!ext && size < 10000) {
    return true;
  }

  return false;
}

function escapeRegex(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 不存在时返回 null，其它错误照抛（技能版用 existsSync + statSync）。 */
async function statOrNull(target) {
  try {
    return await fs.promises.stat(target);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return null;
    }
    throw err;
  }
}

async function existsPath(target) {
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取文件内容 - 统一函数，mode 三选一
 *
 * @param {object} params - { path, mode, from, lines, offset, bytes }
 * @param {(p: string) => string} resolvePath - 沙箱路径解析（越界抛错）
 * @param {object} limits - 上限
 */
async function readFile(params, resolvePath, limits) {
  const { path: filePath, mode = 'lines', from = 1, lines = 100, offset = 0, bytes = 50000 } = params;
  const resolvedPath = resolvePath(filePath);

  const stats = await statOrNull(resolvedPath);
  if (!stats) {
    throw new Error(`File not found: ${resolvedPath}`);
  }

  // Data URL mode - 读取文件为 base64 Data URL（用于多模态 LLM 调用）
  if (mode === 'data_url') {
    if (!stats.isFile()) {
      throw new Error(`Not a file: ${resolvedPath}`);
    }

    if (stats.size > limits.maxDataUrlSize) {
      throw new Error(`File too large for Data URL: ${stats.size} bytes (max: ${limits.maxDataUrlSize})`);
    }

    const buffer = await fs.promises.readFile(resolvedPath);
    const base64 = buffer.toString('base64');

    const ext = path.extname(resolvedPath).slice(1).toLowerCase();
    const mimeType = getMimeType(ext);

    const dataUrl = `data:${mimeType};base64,${base64}`;

    return {
      path: resolvedPath,
      mode: 'data_url',
      mimeType: mimeType,
      dataUrl: dataUrl,
      size: buffer.length,
      sizeHuman: formatBytes(buffer.length),
      usageHint: `在回复中使用 Markdown 格式：![图片描述](data:${mimeType};base64,...)`,
    };
  }

  if (stats.size > limits.maxFileSize) {
    throw new Error(`File too large: ${stats.size} bytes (max: ${limits.maxFileSize})`);
  }

  if (mode === 'bytes') {
    const maxBytes = Math.min(bytes, limits.maxFileSize);
    const handle = await fs.promises.open(resolvedPath, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, offset);

      return {
        path: resolvedPath,
        mode: 'bytes',
        totalSize: stats.size,
        offset: offset,
        bytesRead: bytesRead,
        content: buffer.toString('utf-8', 0, bytesRead),
      };
    } finally {
      await handle.close();
    }
  }

  // Lines mode (default)
  const content = await fs.promises.readFile(resolvedPath, 'utf-8');
  const allLines = content.split('\n');

  const startLine = Math.max(1, from) - 1;
  const endLine = Math.min(allLines.length, startLine + lines);

  const selectedLines = allLines.slice(startLine, endLine);

  return {
    path: resolvedPath,
    mode: 'lines',
    totalLines: allLines.length,
    startLine: startLine + 1,
    endLine: endLine,
    lines: selectedLines,
    content: selectedLines.join('\n'),
  };
}

/**
 * 列出目录内容
 */
async function listFiles(params, resolvePath, limits) {
  const { path: dirPath, recursive = false } = params;
  const resolvedPath = resolvePath(dirPath);

  const stats = await statOrNull(resolvedPath);
  if (!stats) {
    throw new Error(`Directory not found: ${resolvedPath}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Not a directory: ${resolvedPath}`);
  }

  const scanned = { count: 0, truncated: false };

  async function listDirectory(dir, prefix = '') {
    const items = [];
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      if (scanned.count >= limits.maxScanEntries) {
        scanned.truncated = true;
        break;
      }
      scanned.count += 1;

      const itemPath = path.join(dir, entry.name);
      const displayPath = prefix ? `${prefix}/${entry.name}` : entry.name;

      const item = {
        name: entry.name,
        path: displayPath,
        type: entry.isDirectory() ? 'directory' : 'file',
      };

      if (entry.isFile()) {
        try {
          const itemStats = await fs.promises.stat(itemPath);
          item.size = itemStats.size;
          item.modified = itemStats.mtime;
        } catch (e) {
          item.error = e.message;
        }
      }

      items.push(item);

      if (recursive && entry.isDirectory()) {
        const subItems = await listDirectory(itemPath, displayPath);
        items.push(...subItems);
      }
    }

    return items;
  }

  const items = await listDirectory(resolvedPath);

  const result = {
    path: resolvedPath,
    recursive: recursive,
    totalItems: items.length,
    items: items,
  };
  if (scanned.truncated) {
    result.truncated = true;
    result.scanLimit = limits.maxScanEntries;
  }
  return result;
}

/**
 * 跨文件搜索文本（grep）
 *
 * matchCount 是**全量**命中数；matches 只返回前 limits.maxMatches 条，
 * 被截断时显式标 truncated: true（与技能版 matches: results.slice(0, 100) 同性质）。
 */
async function grep(params, resolvePath, limits) {
  const {
    pattern,
    path: dirPath = '.',
    file_pattern = '*',
    use_regex = false,
    ignore_case = true,
  } = params;
  const resolvedPath = resolvePath(dirPath);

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

  const fileRegex = new RegExp('^' + String(file_pattern).replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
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

  // 不存在的路径：沿用技能版现状（statSync 抛裸 ENOENT），不改文案
  const rootStats = await fs.promises.stat(resolvedPath);
  if (rootStats.isDirectory()) {
    await walkDirectory(resolvedPath);
  } else {
    await searchFile(resolvedPath);
  }

  const result = {
    path: resolvedPath,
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

/**
 * 写入文件内容 - 统一函数，mode 二选一
 */
async function writeFileUnified(params, resolvePath) {
  const { path: filePath, content, mode = 'write' } = params;
  const resolvedPath = resolvePath(filePath);

  const dir = path.dirname(resolvedPath);
  if (!(await existsPath(dir))) {
    await fs.promises.mkdir(dir, { recursive: true });
  }

  if (mode === 'append') {
    await fs.promises.appendFile(resolvedPath, content, 'utf-8');
    return {
      success: true,
      path: resolvedPath,
      mode: 'append',
      appendedBytes: Buffer.byteLength(content, 'utf-8'),
    };
  }

  await fs.promises.writeFile(resolvedPath, content, 'utf-8');
  return {
    success: true,
    path: resolvedPath,
    mode: 'write',
    bytesWritten: Buffer.byteLength(content, 'utf-8'),
  };
}

/**
 * 替换文件中的文本
 */
async function replaceInFile(params, resolvePath) {
  const { path: filePath, old: oldText, new: newText } = params;
  const resolvedPath = resolvePath(filePath);

  if (!(await existsPath(resolvedPath))) {
    throw new Error(`File not found: ${resolvedPath}`);
  }

  const content = await fs.promises.readFile(resolvedPath, 'utf-8');
  const newContent = content.split(oldText).join(newText);

  await fs.promises.writeFile(resolvedPath, newContent, 'utf-8');

  const count = (content.match(new RegExp(escapeRegex(oldText), 'g')) || []).length;

  return {
    success: true,
    path: resolvedPath,
    replacements: count,
  };
}

/**
 * 编辑文件行（插入 / 删除）
 */
async function editLines(params, resolvePath) {
  const { path: filePath, operation = 'insert', line, end_line, content } = params;
  const resolvedPath = resolvePath(filePath);

  if (!(await existsPath(resolvedPath))) {
    throw new Error(`File not found: ${resolvedPath}`);
  }

  const fileContent = await fs.promises.readFile(resolvedPath, 'utf-8');
  const lines = fileContent.split('\n');

  const startLineIndex = Math.max(0, Math.min(line - 1, lines.length));
  const endLineIndex = end_line !== undefined
    ? Math.max(0, Math.min(end_line - 1, lines.length - 1))
    : startLineIndex;

  const actualStart = Math.min(startLineIndex, endLineIndex);
  const actualEnd = Math.max(startLineIndex, endLineIndex);

  const result = {
    success: true,
    path: resolvedPath,
    operation: operation,
  };

  switch (operation) {
    case 'insert':
      if (content === undefined) {
        throw new Error('Content is required for insert operation');
      }
      lines.splice(actualStart, 0, content);
      result.insertedAtLine = actualStart + 1;
      result.totalLines = lines.length;
      break;

    case 'delete': {
      const deleteCount = actualEnd - actualStart + 1;
      const deletedLines = lines.splice(actualStart, deleteCount);
      result.deletedLines = deleteCount;
      result.deletedContent = deletedLines.join('\n');
      result.totalLines = lines.length;
      break;
    }

    default:
      throw new Error(`Unknown operation: ${operation}. Use "insert" or "delete". For content replacement, use replace_in_file tool.`);
  }

  await fs.promises.writeFile(resolvedPath, lines.join('\n'), 'utf-8');

  return result;
}

/**
 * 文件系统操作（复制 / 移动 / 删除 / 创建目录）
 */
async function fsAction(params, resolvePath) {
  const { operation = 'copy', source, destination, path: targetPath } = params;

  switch (operation) {
    case 'copy':
    case 'move': {
      if (!source || !destination) {
        throw new Error(`Source and destination are required for ${operation} operation`);
      }
      const resolvedSource = resolvePath(source);
      const resolvedDest = resolvePath(destination);

      if (!(await existsPath(resolvedSource))) {
        throw new Error(`Source not found: ${resolvedSource}`);
      }

      const dir = path.dirname(resolvedDest);
      if (!(await existsPath(dir))) {
        await fs.promises.mkdir(dir, { recursive: true });
      }

      if (operation === 'move') {
        await fs.promises.rename(resolvedSource, resolvedDest);
      } else {
        await fs.promises.copyFile(resolvedSource, resolvedDest);
      }

      return {
        success: true,
        operation: operation,
        source: resolvedSource,
        destination: resolvedDest,
      };
    }

    case 'delete': {
      const deletePath = targetPath || source;
      if (!deletePath) {
        throw new Error('Path is required for delete operation');
      }
      const resolvedPath = resolvePath(deletePath);

      if (!(await existsPath(resolvedPath))) {
        throw new Error(`Path not found: ${resolvedPath}`);
      }

      const stats = await fs.promises.stat(resolvedPath);
      const isDirectory = stats.isDirectory();

      if (isDirectory) {
        await fs.promises.rm(resolvedPath, { recursive: true });
      } else {
        await fs.promises.unlink(resolvedPath);
      }

      return {
        success: true,
        operation: 'delete',
        path: resolvedPath,
        type: isDirectory ? 'directory' : 'file',
      };
    }

    case 'create_dir': {
      const dirPath = targetPath || source;
      if (!dirPath) {
        throw new Error('Path is required for create_dir operation');
      }
      const resolvedPath = resolvePath(dirPath);

      if (await existsPath(resolvedPath)) {
        return {
          success: true,
          operation: 'create_dir',
          path: resolvedPath,
          created: false,
          message: 'Directory already exists',
        };
      }

      await fs.promises.mkdir(resolvedPath, { recursive: true });

      return {
        success: true,
        operation: 'create_dir',
        path: resolvedPath,
        created: true,
      };
    }

    default:
      throw new Error(`Unknown operation: ${operation}. Use "copy", "move", "delete", or "create_dir".`);
  }
}

/**
 * 流式计算文件 hash（不整体读进内存）
 */
function calculateFileHash(filePath, algorithm) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    const stream = fs.createReadStream(filePath);

    stream.on('data', (chunk) => {
      hash.update(chunk);
    });

    stream.on('end', () => {
      resolve({
        algorithm: algorithm,
        hash: hash.digest('hex'),
      });
    });

    stream.on('error', (err) => {
      reject(err);
    });
  });
}

/**
 * 获取文件或目录信息（元数据）
 */
async function getFileInfo(params, resolvePath, limits) {
  const { path: targetPath, include_content_preview = false, hash = false } = params;
  const resolvedPath = resolvePath(targetPath);

  const stats = await statOrNull(resolvedPath);

  if (!stats) {
    return {
      exists: false,
      path: resolvedPath,
      message: 'File or directory does not exist',
    };
  }

  const isDirectory = stats.isDirectory();
  const isFile = stats.isFile();

  const pathInfo = {
    fullPath: resolvedPath,
    directory: path.dirname(resolvedPath),
    baseName: path.basename(resolvedPath),
    extension: '',
    fileNameWithoutExt: '',
  };

  if (isFile) {
    const ext = path.extname(resolvedPath);
    pathInfo.extension = ext ? ext.slice(1).toLowerCase() : '';
    pathInfo.fileNameWithoutExt = path.basename(resolvedPath, ext);
  }

  const result = {
    exists: true,
    path: resolvedPath,
    type: isDirectory ? 'directory' : (isFile ? 'file' : 'unknown'),
    size: stats.size,
    sizeHuman: formatBytes(stats.size),
    created: stats.birthtime,
    modified: stats.mtime,
    accessed: stats.atime,
    isReadOnly: !(stats.mode & 0o200),
    pathInfo: pathInfo,
  };

  if (isDirectory) {
    try {
      const entries = await fs.promises.readdir(resolvedPath, { withFileTypes: true });
      const fileCount = entries.filter(e => e.isFile()).length;
      const dirCount = entries.filter(e => e.isDirectory()).length;

      result.directoryInfo = {
        totalItems: entries.length,
        fileCount: fileCount,
        directoryCount: dirCount,
        items: entries.slice(0, 20).map(e => ({
          name: e.name,
          type: e.isDirectory() ? 'directory' : 'file',
        })),
        truncated: entries.length > 20,
      };
    } catch (e) {
      result.directoryInfo = {
        error: e.message,
      };
    }
  }

  if (isFile) {
    result.mimeType = getMimeType(pathInfo.extension);

    const isText = isTextFile(pathInfo.extension, stats.size);
    result.isTextFile = isText;

    if (include_content_preview && isText && stats.size <= 10000) {
      try {
        const content = await fs.promises.readFile(resolvedPath, 'utf-8');
        const lines = content.split('\n');
        result.contentPreview = {
          totalLines: lines.length,
          totalChars: content.length,
          firstLines: lines.slice(0, 10),
          truncated: lines.length > 10,
        };
      } catch (e) {
        result.contentPreview = {
          error: e.message,
        };
      }
    }

    if (stats.size > limits.maxFileSize) {
      result.warning = `File is larger than ${formatBytes(limits.maxFileSize)}, may not be readable`;
    }

    if (hash && typeof hash === 'string') {
      const validAlgorithms = ['md5', 'sha256', 'sha1'];
      const algorithm = hash.toLowerCase();

      if (!validAlgorithms.includes(algorithm)) {
        result.hashError = `Invalid hash algorithm: ${hash}. Valid options: ${validAlgorithms.join(', ')}`;
      } else {
        try {
          result.hash = await calculateFileHash(resolvedPath, algorithm);
        } catch (e) {
          result.hashError = e.message;
        }
      }
    }
  }

  return result;
}

const HANDLERS = {
  read_file: readFile,
  list_files: listFiles,
  grep,
  write_file: writeFileUnified,
  replace_in_file: replaceInFile,
  edit_lines: editLines,
  action: fsAction,
  info: getFileInfo,
};

/** 只提前返回错误，不保证真正中断 in-flight 的 fs 调用（D8）。 */
function withTimeout(promise, ms) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return promise;
  }
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Tool timed out after ${ms}ms`)), ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function describeLimits(limits) {
  const merged = { ...FS_TOOL_LIMITS, ...(limits || {}) };
  return merged;
}

/**
 * 执行 fs 内置工具，返回完整信封（success / data|error / toolId / toolName / duration）。
 *
 * @param {string} toolName - 裸工具名（read_file / write_file / ...）
 * @param {object} params - 工具参数
 * @param {object} context - 执行上下文（用 taskContext.absolute_workspace_path 或 userId 推根）
 * @param {string} display - 显示名，如 'fs/read_file'
 * @param {object} limits - 可注入上限（默认 FS_TOOL_LIMITS）
 */
export async function executeFsTool(toolName, params = {}, context = {}, display = toolName, limits = FS_TOOL_LIMITS) {
  const start = Date.now();
  const effectiveLimits = describeLimits(limits);

  try {
    const root = resolveRoot(context);
    if (!root || !path.isAbsolute(root)) {
      return {
        success: false,
        error: NO_ROOT_ERROR,
        toolId: toolName,
        toolName: display,
        duration: Date.now() - start,
      };
    }

    const handler = HANDLERS[toolName];
    if (!handler) {
      throw new Error(`Unknown tool: ${toolName}. Supported tools: read_file, list_files, grep, write_file, replace_in_file, edit_lines, action, info`);
    }

    const resolvePath = (userPath) => resolveSandboxPath(String(userPath), [root], root);
    const run = () => Promise.resolve(handler(params || {}, resolvePath, effectiveLimits));

    const data = TIMEOUT_TOOLS.has(toolName)
      ? await withTimeout(run(), effectiveLimits.readTimeoutMs)
      : await run();

    return {
      success: true,
      data,
      toolId: toolName,
      toolName: display,
      duration: Date.now() - start,
    };
  } catch (error) {
    return {
      success: false,
      error: error.message,
      toolId: toolName,
      toolName: display,
      duration: Date.now() - start,
    };
  }
}

/** 单条 description 上限 600 字符（模型每轮都要看这 8 个定义）。 */
const READ_FILE_DESC = [
  '读取文件内容，支持多种模式。参数：path(必需)-文件路径, mode(可选)-读取模式(lines/bytes/data_url), from(可选)-起始行, lines(可选)-行数, offset(可选)-起始字节, bytes(可选)-字节数',
  "mode='lines'(默认)按行读文本，大文件用 from/lines 分块；mode='bytes' 按字节读片段（offset/bytes）；",
  "mode='data_url' 把文件转成 base64 Data URL，专供多模态模型「看见」图片（png/jpg/gif/webp/svg、pdf 等，上限 10MB），纯文本模型会忽略图片数据。",
  '⚠️ 读取前建议先调 info 获取文件信息。路径相对本人工作区，越界会被拒绝。',
].join('\n');

const LIST_FILES_DESC = [
  '列出目录内容。参数：path(必需)-目录路径, recursive(可选)-递归列出（默认: false）',
  '返回 items（name/path/type/size/modified）与 totalItems；扫描条目超上限时标 truncated=true。',
].join('\n');

const GREP_DESC = [
  '跨文件搜索文本。参数：pattern(必需)-搜索模式, path(可选)-文件或目录路径, file_pattern(可选)-文件模式过滤, use_regex(可选)-使用正则模式, ignore_case(可选)-忽略大小写',
  '默认按字面字符串匹配（ignore_case 默认 true）；use_regex=true 时按正则。',
  'matchCount 是全量命中数，matches 只返回前若干条，被截断时 truncated=true。不读超过 50MB 的文件。',
].join('\n');

const WRITE_FILE_DESC = [
  '写入内容到文件。参数：path(必需)-文件路径, content(必需)-写入内容, mode(可选)-写入模式(write/append)',
  "mode='write'(默认)覆盖写，'append' 追加；父目录不存在时自动创建。",
].join('\n');

const REPLACE_DESC = [
  '替换文件中的文本。参数：path(必需)-文件路径, old(必需)-要替换的文本, new(必需)-替换后的文本',
  '替换全部命中处（字面匹配，不做正则），返回 replacements 次数。',
].join('\n');

const EDIT_LINES_DESC = [
  '编辑文件行。参数：path(必需)-文件路径, operation(可选)-操作类型(insert/delete), line(必需)-行号, end_line(可选)-结束行, content(insert时必需)-插入内容',
  'operation 默认 insert：在 line 之前插入 content；delete 删除 line~end_line（含）。整段文本替换请用 replace_in_file。',
].join('\n');

const ACTION_DESC = [
  '统一的文件系统操作。参数：operation(可选)-操作类型(copy/move/delete/create_dir), source(copy/move时必需)-源路径, destination(copy/move时必需)-目标路径, path(delete/create_dir时必需)-路径',
  'operation 默认 copy；delete 对目录递归删除；create_dir 已存在时返回 created=false 而不报错。源与目标都必须在本人工作区内。',
].join('\n');

const INFO_DESC = [
  '获取文件或目录的详细元数据。建议在其他操作前先调用。参数：path(必需)-文件或目录路径, include_content_preview(可选)-包含内容预览, hash(可选)-计算文件哈希(md5/sha256/sha1)',
  '返回 exists/type/size/sizeHuman/created/modified/accessed/isReadOnly/pathInfo，目录另有 directoryInfo，文件另有 mimeType/isTextFile/contentPreview。',
  'hash 用流式计算，不整体读入内存；不存在的路径返回 exists=false 而不报错。',
].join('\n');

function definition(name, description, properties, required) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        properties,
        required,
      },
    },
    _meta: {
      builtin: true,
      toolName: name,
      skillNamespace: 'fs',
    },
  };
}

export const FS_TOOL_DEFINITIONS = [
  definition('read_file', READ_FILE_DESC, {
    path: { type: 'string', description: '文件路径' },
    mode: { type: 'string', enum: ['lines', 'bytes', 'data_url'], description: '读取模式' },
    from: { type: 'number', description: '起始行号（lines模式，1-based）' },
    lines: { type: 'number', description: '读取行数（lines模式）' },
    offset: { type: 'number', description: '字节偏移（bytes模式）' },
    bytes: { type: 'number', description: '读取字节数（bytes模式）' },
  }, ['path']),
  definition('list_files', LIST_FILES_DESC, {
    path: { type: 'string', description: '目录路径' },
    recursive: { type: 'boolean', description: '是否递归列出' },
  }, ['path']),
  definition('grep', GREP_DESC, {
    pattern: { type: 'string', description: '搜索模式' },
    path: { type: 'string', description: '文件或目录路径' },
    file_pattern: { type: 'string', description: '文件匹配模式' },
    use_regex: { type: 'boolean', description: '使用正则表达式' },
    ignore_case: { type: 'boolean', description: '忽略大小写' },
  }, ['pattern']),
  definition('write_file', WRITE_FILE_DESC, {
    path: { type: 'string', description: '文件路径' },
    content: { type: 'string', description: '文件内容' },
    mode: { type: 'string', enum: ['write', 'append'], description: '写入模式' },
  }, ['path', 'content']),
  definition('replace_in_file', REPLACE_DESC, {
    path: { type: 'string', description: '文件路径' },
    old: { type: 'string', description: '要替换的文本' },
    new: { type: 'string', description: '替换后的文本' },
  }, ['path', 'old', 'new']),
  definition('edit_lines', EDIT_LINES_DESC, {
    path: { type: 'string', description: '文件路径' },
    operation: { type: 'string', enum: ['insert', 'delete'], description: '操作类型' },
    line: { type: 'number', description: '行号（1-based）' },
    end_line: { type: 'number', description: '结束行号（delete操作）' },
    content: { type: 'string', description: '插入内容（insert操作）' },
  }, ['path', 'line']),
  definition('action', ACTION_DESC, {
    operation: { type: 'string', enum: ['copy', 'move', 'delete', 'create_dir'], description: '操作类型' },
    source: { type: 'string', description: '源路径' },
    destination: { type: 'string', description: '目标路径' },
    path: { type: 'string', description: '目标路径（delete/create_dir）' },
  }, []),
  definition('info', INFO_DESC, {
    path: { type: 'string', description: '文件或目录路径' },
    include_content_preview: { type: 'boolean', description: '包含内容预览' },
    hash: { type: 'string', enum: ['md5', 'sha256', 'sha1'], description: '计算文件哈希' },
  }, ['path']),
];

export default { FS_TOOL_DEFINITIONS, FS_TOOL_NAMES, FS_TOOL_LIMITS, executeFsTool };
