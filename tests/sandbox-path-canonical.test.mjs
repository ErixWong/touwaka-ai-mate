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
import { createRestrictedFs } from '../lib/sandbox-fs.js';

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
