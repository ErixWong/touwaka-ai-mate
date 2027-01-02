/**
 * Sandbox FS —— 受限 fs 代理（唯一实现）
 *
 * 消费方：
 *   - lib/skill-runner.js（技能子进程里的 require('fs')）
 *   - lib/script-wrapper/node-sandbox.js（内置 execute 工具的 nodejs/python 脚本沙箱）
 *
 * 校验口径（issue #1342）：
 *   1. 字面路径先做前缀检查（快速拒绝，保持既有报错文案 'Path not allowed in sandbox'）
 *   2. 再做 canonical 检查：realpath 最长存在祖先（跟随符号链接），结果必须仍在允许根内
 *   3. canonical 检查通过即放行；末段是符号链接时，指向根内的链接放行，
 *      被拒的是「指向根外的链接」与「悬空链接」（否则写操作会顺着链接落到根外）
 *
 * 已知限制：路径校验与真正的 fs 调用之间不是原子操作（TOCTOU）。本模块只保证
 * 「按调用时刻的路径解析结果」不出根；要抵御并发的文件系统篡改需要 OS 级隔离，见 issue #1316。
 */

import fs from 'fs';
import path from 'path';
import url from 'url';

export const FS_PATH_METHODS = new Set([
  // 同步读取（注意：fstat/fstatSync 首参是 fd 而非路径，不列入此名单）
  'readFileSync', 'openSync', 'open',
  // 异步读取
  'readFile', 'read', 'readdir', 'readdirSync',
  // 写入
  'writeFileSync', 'writeFile', 'appendFileSync', 'appendFile',
  // 目录
  'mkdirSync', 'mkdir', 'rmdirSync', 'rmdir', 'mkdtempSync', 'mkdtemp',
  // 删除
  'rmSync', 'rm', 'unlinkSync', 'unlink',
  // 状态
  'statSync', 'stat', 'lstatSync', 'lstat', 'existsSync', 'exists', 'accessSync', 'access',
  // 文件操作
  'renameSync', 'rename', 'copyFileSync', 'copyFile', 'truncateSync', 'truncate',
  // 符号链接 / 真实路径
  'symlinkSync', 'symlink', 'readlinkSync', 'readlink', 'linkSync', 'link',
  'realpathSync', 'realpath',
  // 文件监视
  'watch', 'watchFile', 'unwatchFile',
  // 流
  'createReadStream', 'createWriteStream',
  // 权限 / 属主 / 时间戳
  'chown', 'chownSync', 'chmod', 'chmodSync',
  'lchown', 'lchownSync', 'lutimes', 'lutimesSync', 'utimes', 'utimesSync',
  // 复制 / 通配 / blob / 文件系统状态 / 目录句柄
  'cp', 'cpSync', 'glob', 'globSync', 'openAsBlob', 'statfs', 'statfsSync',
  'opendir', 'opendirSync',
]);

export const FS_PROMISES_PATH_METHODS = new Set([
  'readFile', 'writeFile', 'appendFile', 'readdir', 'mkdir', 'rmdir', 'rm',
  'stat', 'lstat', 'access', 'open', 'rename', 'copyFile', 'link', 'unlink',
  'symlink', 'readlink', 'truncate', 'mkdtemp', 'watch', 'realpath',
  'cp', 'glob', 'opendir', 'statfs', 'chmod', 'lchmod', 'lchown', 'chown', 'utimes', 'lutimes',
]);

// 第二个参数也是路径的方法（symlink 的 args[1] 是链接落点，issue #1342）
const TWO_PATH_METHODS = new Set([
  'rename', 'renameSync', 'copyFile', 'copyFileSync',
  'link', 'linkSync', 'symlink', 'symlinkSync',
  'cp', 'cpSync',
]);

// 只在参数确实是路径（string / Buffer / URL）时才做替换；fd（number）重载不动
const isPathLike = (v) => typeof v === 'string' || Buffer.isBuffer(v) || v instanceof URL;

function toAbsolute(filePath, baseCwd) {
  const pathStr = Buffer.isBuffer(filePath) ? filePath.toString('utf8') : String(filePath);
  let resolvedPath = pathStr;
  if (pathStr.startsWith('file://')) {
    try {
      resolvedPath = url.fileURLToPath(pathStr);
    } catch {
      resolvedPath = pathStr;
    }
  }
  return path.isAbsolute(resolvedPath)
    ? path.resolve(resolvedPath)
    : path.resolve(baseCwd, resolvedPath);
}

function notAllowedMessage(absolutePath, allowedPaths) {
  return `Path not allowed in sandbox: ${absolutePath}\n` +
    `Allowed paths: ${allowedPaths.map(p => path.resolve(p)).join(', ')}`;
}

/**
 * 取 canonical 路径：realpath 最近的存在祖先 + 拼回尾部。
 * 末段自身是符号链接（含悬空链接）一律拒绝。
 */
function canonicalize(inputPath) {
  try {
    return fs.realpathSync(inputPath);
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      throw new Error(`Path not allowed in sandbox: ${inputPath}`);
    }
  }

  let stat = null;
  try {
    stat = fs.lstatSync(inputPath);
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      throw new Error(`Path not allowed in sandbox: ${inputPath}`);
    }
  }
  if (stat && stat.isSymbolicLink()) {
    // 悬空链接：写操作会顺着它落到根外
    throw new Error(`Path not allowed in sandbox: ${inputPath}`);
  }

  let current = inputPath;
  const tail = [];
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) {
      return path.resolve(current, ...tail.reverse());
    }
    tail.push(path.basename(current));
    current = parent;
    try {
      const real = fs.realpathSync(current);
      return path.resolve(real, ...tail.reverse());
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        throw new Error(`Path not allowed in sandbox: ${inputPath}`);
      }
    }
  }
}

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(candidate, roots) {
  const target = normalizeForCompare(candidate);
  return roots.some(root => {
    const normalizedRoot = normalizeForCompare(root);
    const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : normalizedRoot + path.sep;
    return target === normalizedRoot || target.startsWith(prefix);
  });
}

export function resolveSandboxPath(filePath, allowedPaths, baseCwd) {
  const absolutePath = toAbsolute(filePath, baseCwd);
  const literalRoots = allowedPaths.map(p => path.resolve(p));
  const canonicalRoots = literalRoots.map(p => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  });

  // 1) 字面前缀（快速拒绝，保持既有报错文案）
  if (!isInside(absolutePath, literalRoots)) {
    throw new Error(notAllowedMessage(absolutePath, allowedPaths));
  }

  // 2) canonical 校验（跟随符号链接）
  const canonical = canonicalize(absolutePath);
  if (!isInside(canonical, canonicalRoots)) {
    throw new Error(notAllowedMessage(absolutePath, allowedPaths));
  }

  return absolutePath;
}

export function createRestrictedFsPromises(allowedPaths, originalPromises, baseCwd) {
  const checkPath = (filePath) => resolveSandboxPath(filePath, allowedPaths, baseCwd);

  return new Proxy(originalPromises, {
    get(target, prop) {
      const originalValue = target[prop];
      if (FS_PROMISES_PATH_METHODS.has(prop) && typeof originalValue === 'function') {
        return function(...args) {
          try {
            if (args.length > 0 && isPathLike(args[0])) {
              args[0] = checkPath(args[0]);
            }
            if (TWO_PATH_METHODS.has(prop) && args.length > 1 && isPathLike(args[1])) {
              args[1] = checkPath(args[1]);
            }
          } catch (err) {
            // promises API 不抛同步异常：校验失败转为 rejected promise
            return Promise.reject(err);
          }
          return originalValue.apply(target, args);
        };
      }
      return originalValue;
    },
  });
}

export function createRestrictedFs(allowedPaths, baseCwd, baseFs = fs) {
  const checkPath = (filePath) => resolveSandboxPath(filePath, allowedPaths, baseCwd);

  return new Proxy(baseFs, {
    get(target, prop) {
      if (prop === 'promises') {
        return createRestrictedFsPromises(allowedPaths, target.promises, baseCwd);
      }

      const originalValue = target[prop];
      if (FS_PATH_METHODS.has(prop) && typeof originalValue === 'function') {
        return function(...args) {
          if (args.length > 0 && isPathLike(args[0])) {
            args[0] = checkPath(args[0]);
          }
          if (TWO_PATH_METHODS.has(prop) && args.length > 1 && isPathLike(args[1])) {
            args[1] = checkPath(args[1]);
          }
          return originalValue.apply(target, args);
        };
      }
      return originalValue;
    },
  });
}
