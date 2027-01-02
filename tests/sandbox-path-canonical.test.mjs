/**
 * issue #1342：沙箱路径校验必须做 canonical（realpath）解析，
 * 并检查 symlink 这类「第二个路径参数」方法的 args[1]。
 *
 * 运行：node --test tests/sandbox-path-canonical.test.mjs
 * 由 scripts/run-tests.mjs 的磁盘扫描（tests 目录下的 .test.js / .test.mjs）自动发现。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRestrictedFs, FS_PATH_METHODS, FS_PROMISES_PATH_METHODS } from '../lib/sandbox-fs.js';

/** 建一个临时沙箱根（inside/）与根外目录（outside/），返回 realpath 后的路径 */
function makeSandbox(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const inside = path.join(tmp, 'inside');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(inside);
  fs.mkdirSync(outside);

  return { tmp, inside, outside, fs: createRestrictedFs([inside], inside) };
}

test('允许目录内的普通读写照常工作', (t) => {
  const { inside, fs: restrictedFs } = makeSandbox(t);
  const file = path.join(inside, 'normal.txt');

  restrictedFs.writeFileSync(file, 'hello', 'utf-8');
  assert.equal(restrictedFs.readFileSync(file, 'utf-8'), 'hello');
  assert.equal(restrictedFs.readFileSync(path.join(inside, 'normal.txt'), 'utf-8'), 'hello');
  assert.equal(restrictedFs.existsSync(file), true);
});

test('允许目录内的目录符号链接指向外部目录 → 读取被拒', (t) => {
  const { inside, outside, fs: restrictedFs } = makeSandbox(t);

  // 外部目录里放一个秘密文件，再用原生 fs 在允许目录里造一个指向它的目录符号链接
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, 'top secret', 'utf-8');
  const linkDir = path.join(inside, 'link-dir');
  fs.symlinkSync(outside, linkDir, 'dir');

  assert.throws(
    () => restrictedFs.readFileSync(path.join(linkDir, 'secret.txt'), 'utf-8'),
    (err) => err.message.includes('Path not allowed')
  );

  // 原生读法确实能读到，证明被拒是 canonical 校验的功劳而非文件不存在
  assert.equal(fs.readFileSync(path.join(linkDir, 'secret.txt'), 'utf-8'), 'top secret');
});

test('允许目录内的悬空符号链接指向外部 → 写入被拒且不创建外部文件', (t) => {
  const { inside, outside, fs: restrictedFs } = makeSandbox(t);

  const outsideTarget = path.join(outside, 'not-yet-created.txt');
  const dangling = path.join(inside, 'dangling.txt');
  fs.symlinkSync(outsideTarget, dangling, 'file');

  assert.throws(
    () => restrictedFs.writeFileSync(dangling, 'x', 'utf-8'),
    (err) => err.message.includes('Path not allowed')
  );

  // 写操作绝不能顺着悬空链接落到根外
  assert.equal(fs.existsSync(outsideTarget), false);
});

test('经受限 fs 在允许目录之外创建符号链接 → args[1] 也被校验', (t) => {
  const { inside, outside, fs: restrictedFs } = makeSandbox(t);

  const insideFile = path.join(inside, 'src.txt');
  fs.writeFileSync(insideFile, 'src', 'utf-8');
  const outsideLinkPath = path.join(outside, 'escape-link.txt');

  // 第一个参数在允许目录内，只有链接落点在外部（issue #1342 的漏检项）
  assert.throws(
    () => restrictedFs.symlinkSync(insideFile, outsideLinkPath),
    (err) => err.message.includes('Path not allowed')
  );
  assert.equal(fs.existsSync(outsideLinkPath), false);
});

test('经受限 fs 在允许目录内创建指向外部的符号链接 → args[0] 被拒', (t) => {
  const { inside, outside, fs: restrictedFs } = makeSandbox(t);

  const outsideFile = path.join(outside, 'target.txt');
  fs.writeFileSync(outsideFile, 'target', 'utf-8');
  const insideLinkPath = path.join(inside, 'link-to-outside.txt');

  assert.throws(
    () => restrictedFs.symlinkSync(outsideFile, insideLinkPath),
    (err) => err.message.includes('Path not allowed')
  );
  assert.equal(fs.existsSync(insideLinkPath), false);
});

test('cpSync 把根外文件拷进内部 → 逃逸被拒且不落盘', (t) => {
  const { inside, outside, fs: restrictedFs } = makeSandbox(t);

  const outsideSecret = path.join(outside, 'secret.txt');
  fs.writeFileSync(outsideSecret, 'TOPSECRET', 'utf-8');
  const stolen = path.join(inside, 'stolen.txt');

  assert.throws(
    () => restrictedFs.cpSync(outsideSecret, stolen),
    (err) => err.message.includes('Path not allowed')
  );
  assert.equal(fs.existsSync(stolen), false);
});

test('opendirSync 列根外目录 → 逃逸被拒', (t) => {
  const { outside, fs: restrictedFs } = makeSandbox(t);

  assert.throws(
    () => restrictedFs.opendirSync(outside),
    (err) => err.message.includes('Path not allowed')
  );
});

test('fd 重载不被误伤（fstatSync/readFileSync 传 fd）', (t) => {
  const { inside, fs: restrictedFs } = makeSandbox(t);

  const insideFile = path.join(inside, 'fd.txt');
  fs.writeFileSync(insideFile, 'content-by-fd', 'utf-8');

  const fd = fs.openSync(insideFile, 'r');
  t.after(() => { try { fs.closeSync(fd); } catch { /* noop */ } });

  const st = restrictedFs.fstatSync(fd);
  assert.equal(typeof st.size, 'number');
  assert.equal(restrictedFs.readFileSync(fd, 'utf-8'), 'content-by-fd');
});

test('promises 版 symlink 的第二参数被校验', async (t) => {
  const { inside, outside, fs: restrictedFs } = makeSandbox(t);

  const insideFile = path.join(inside, 'psrc.txt');
  fs.writeFileSync(insideFile, 'psrc', 'utf-8');
  const outsideLinkPath = path.join(outside, 'escape-p-link.txt');

  await assert.rejects(
    () => restrictedFs.promises.symlink(insideFile, outsideLinkPath),
    /Path not allowed/
  );
});

test('名单契约守卫：取路径的 fs 方法必须全部登记', () => {
  const EXPECTED_SYNC_PATH_METHODS = [
    'readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'rmdirSync', 'rmSync',
    'unlinkSync', 'renameSync', 'copyFileSync', 'cpSync', 'linkSync', 'symlinkSync',
    'readlinkSync', 'realpathSync', 'statSync', 'lstatSync', 'existsSync', 'accessSync',
    'openSync', 'openAsBlob', 'opendirSync', 'globSync', 'createReadStream', 'createWriteStream',
    'mkdtempSync', 'truncateSync', 'chmodSync', 'chownSync', 'utimesSync', 'statfsSync', 'watch',
  ];
  const EXPECTED_PROMISES_PATH_METHODS = [
    'cp', 'opendir', 'glob', 'statfs', 'chmod', 'chown', 'utimes', 'lutimes', 'lchown', 'lchmod',
  ];

  for (const m of EXPECTED_SYNC_PATH_METHODS) {
    assert.ok(FS_PATH_METHODS.has(m), `FS_PATH_METHODS 缺少同步路径方法: ${m}`);
  }
  for (const m of EXPECTED_PROMISES_PATH_METHODS) {
    assert.ok(FS_PROMISES_PATH_METHODS.has(m), `FS_PROMISES_PATH_METHODS 缺少 promises 路径方法: ${m}`);
  }
});
