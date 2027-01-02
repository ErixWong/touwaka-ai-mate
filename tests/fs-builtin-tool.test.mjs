/**
 * Tests for the fs builtin tools (issue #1343, M1).
 *
 * Usage:
 *   node --test tests/fs-builtin-tool.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FS_TOOL_DEFINITIONS,
  FS_TOOL_NAMES,
  FS_TOOL_LIMITS,
  executeFsTool,
} from '../lib/fs-tool.js';
import ToolManager from '../lib/tool-manager.js';
import { CAPABILITY_KINDS } from '../lib/capability-registry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXPECTED_NAMES = ['info', 'read_file', 'list_files', 'grep', 'write_file', 'replace_in_file', 'edit_lines', 'action'];

function makeWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-builtin-test-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-builtin-outside-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  return { root, outside, context: { taskContext: { absolute_workspace_path: root } } };
}

test('1. 8 个定义齐全、无 allowedRoles、skillNamespace=fs', () => {
  const names = FS_TOOL_DEFINITIONS.map(d => d.function.name).sort();
  assert.deepEqual(names, [...EXPECTED_NAMES].sort());
  assert.equal(FS_TOOL_DEFINITIONS.length, 8);

  for (const definition of FS_TOOL_DEFINITIONS) {
    assert.equal(definition.type, 'function');
    assert.equal(definition._meta.builtin, true);
    assert.equal(definition._meta.toolName, definition.function.name);
    assert.equal(definition._meta.skillNamespace, 'fs');
    assert.equal(definition._meta.allowedRoles, undefined, `${definition.function.name} 不应有 allowedRoles`);
    assert.ok(definition.function.description.length > 0);
    assert.ok(
      definition.function.description.length <= 600,
      `${definition.function.name} description 超过 600 字符: ${definition.function.description.length}`,
    );
    assert.equal(definition.function.parameters.type, 'object');
  }

  assert.deepEqual([...FS_TOOL_NAMES].sort(), [...EXPECTED_NAMES].sort());

  // required 以 DB 权威版本为准
  const requiredOf = (name) => FS_TOOL_DEFINITIONS
    .find(d => d.function.name === name).function.parameters.required;
  assert.deepEqual(requiredOf('read_file'), ['path']);
  assert.deepEqual(requiredOf('list_files'), ['path']);
  assert.deepEqual(requiredOf('grep'), ['pattern']);
  assert.deepEqual(requiredOf('write_file'), ['path', 'content']);
  assert.deepEqual(requiredOf('replace_in_file'), ['path', 'old', 'new']);
  assert.deepEqual(requiredOf('edit_lines'), ['path', 'line']);
  assert.deepEqual(requiredOf('action'), []);
  assert.deepEqual(requiredOf('info'), ['path']);

  // read_file 要写清 data_url 是给多模态模型看图用的
  const readDesc = FS_TOOL_DEFINITIONS.find(d => d.function.name === 'read_file').function.description;
  assert.match(readDesc, /data_url/);
  assert.match(readDesc, /多模态/);
});

test('2. 内置工具名全仓唯一（含 8 个 fs 裸名）', () => {
  const manager = new ToolManager(null, 'x');
  const entries = manager.capabilityRegistry.list({ kind: CAPABILITY_KINDS.BUILTIN, includeDenied: true });
  const ids = entries.map(e => e.id);

  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(duplicates, [], `内置工具名重复: ${duplicates.join(', ')}`);

  for (const name of EXPECTED_NAMES) {
    assert.ok(ids.includes(name), `内置能力缺少 ${name}`);
    assert.equal(manager.capabilityRegistry.get(name).kind, CAPABILITY_KINDS.BUILTIN);
  }
});

test('3. 跨调用状态连续（write_file 对后续 read_file 可见）', async (t) => {
  const { root, context } = makeWorkspace(t);

  const written = await executeFsTool('write_file', { path: 'note.txt', content: 'line1\nline2\nline3\n' }, context);
  assert.equal(written.success, true, JSON.stringify(written.error));

  const read = await executeFsTool('read_file', { path: 'note.txt', from: 2, lines: 1 }, context);
  assert.equal(read.success, true, JSON.stringify(read.error));
  assert.equal(read.data.mode, 'lines');
  assert.deepEqual(read.data.lines, ['line2']);
  assert.equal(read.data.totalLines, 4);

  const info = await executeFsTool('info', { path: 'note.txt' }, context);
  assert.equal(info.success, true, JSON.stringify(info.error));
  assert.equal(info.data.exists, true);
  assert.equal(info.data.type, 'file');
  assert.equal(info.data.size, Buffer.byteLength('line1\nline2\nline3\n'));
  assert.ok(fs.existsSync(path.join(root, 'note.txt')));
});

test('4. 越界拒绝 + 根内绝对路径正向控制', async (t) => {
  const { root, outside, context } = makeWorkspace(t);
  fs.writeFileSync(path.join(root, 'a.txt'), 'inside\n');
  const outsideFile = path.join(outside, 'target.txt');
  fs.writeFileSync(outsideFile, 'outside\n');
  fs.symlinkSync(outsideFile, path.join(root, 'link.txt'));

  const escaped = await executeFsTool('read_file', { path: '../escape.txt' }, context);
  assert.equal(escaped.success, false);
  assert.match(escaped.error, /Path not allowed in sandbox/);

  const systemPath = await executeFsTool('read_file', { path: '/etc/hosts' }, context);
  assert.equal(systemPath.success, false);
  assert.match(systemPath.error, /Path not allowed in sandbox/);

  const symlinkOut = await executeFsTool('read_file', { path: 'link.txt' }, context);
  assert.equal(symlinkOut.success, false);
  assert.match(symlinkOut.error, /Path not allowed in sandbox/);

  // 正向控制：根内绝对路径必须成功（防「拒绝一切绝对路径」的假绿实现）
  const absolute = await executeFsTool('read_file', { path: path.join(root, 'a.txt') }, context);
  assert.equal(absolute.success, true, JSON.stringify(absolute.error));
  // lines 模式 content = 选中行拼接，末尾换行会留下一个空行（与技能版一致）
  assert.deepEqual(absolute.data.lines, ['inside', '']);
  assert.equal(absolute.data.content, 'inside\n');
});

test('5. 不 spawn：源码静态守卫 + 运行时 skillLoader 桩', async (t) => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'fs-tool.js'), 'utf-8');
  for (const forbidden of ['child_process', 'spawn', 'skill-runner']) {
    assert.ok(!source.includes(forbidden), `lib/fs-tool.js 不应出现 ${forbidden}`);
  }

  const { root, context } = makeWorkspace(t);
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello\n');

  const manager = new ToolManager(null, 'x');
  let skillCalls = 0;
  manager.skillLoader.executeSkillTool = async () => {
    skillCalls += 1;
    throw new Error('skill subprocess must not be used by builtin fs tools');
  };

  const result = await manager.executeTool('read_file', { path: 'a.txt' }, context);
  assert.equal(skillCalls, 0);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data.content, 'hello\n');
  assert.equal(result.toolName, 'fs/read_file');
});

test('6. 信封齐全（toolId 裸名 / toolName 显示名 / duration 数值）', async (t) => {
  const { root, context } = makeWorkspace(t);
  fs.writeFileSync(path.join(root, 'a.txt'), 'envelope\n');

  const ok = await executeFsTool('read_file', { path: 'a.txt' }, context, 'fs/read_file');
  assert.equal(ok.success, true, JSON.stringify(ok.error));
  assert.equal(ok.toolId, 'read_file');
  assert.equal(ok.toolName, 'fs/read_file');
  assert.equal(typeof ok.duration, 'number');
  assert.ok(Number.isFinite(ok.duration));
  assert.ok(ok.data);
  assert.equal(ok.error, undefined);

  const failed = await executeFsTool('read_file', { path: 'missing.txt' }, context, 'fs/read_file');
  assert.equal(failed.success, false);
  assert.equal(failed.toolId, 'read_file');
  assert.equal(failed.toolName, 'fs/read_file');
  assert.equal(typeof failed.duration, 'number');
  assert.match(failed.error, /^File not found: /);
});

test('7. 多模态形状：data_url 返回 data:image/ 前缀', async (t) => {
  const { root, context } = makeWorkspace(t);
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  fs.writeFileSync(path.join(root, 'fake.png'), pngHeader);

  const result = await executeFsTool('read_file', { path: 'fake.png', mode: 'data_url' }, context, 'fs/read_file');
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.equal(result.data.mode, 'data_url');
  assert.equal(result.data.mimeType, 'image/png');
  assert.ok(result.data.dataUrl.startsWith('data:image/'), result.data.dataUrl.slice(0, 40));
  assert.equal(result.data.size, pngHeader.length);
  assert.equal(Buffer.from(result.data.dataUrl.split(',')[1], 'base64').toString('hex'), pngHeader.toString('hex'));
});

test('8. 体积上限可注入（File too large）', async (t) => {
  const { root, context } = makeWorkspace(t);
  fs.writeFileSync(path.join(root, 'big.txt'), 'x'.repeat(64));

  const result = await executeFsTool(
    'read_file',
    { path: 'big.txt' },
    context,
    'fs/read_file',
    { ...FS_TOOL_LIMITS, maxFileSize: 10 },
  );
  assert.equal(result.success, false);
  assert.match(result.error, /File too large: 64 bytes \(max: 10\)/);

  // data_url 上限独立，且默认上限仍在（未被注入的 partial limits 冲掉）
  assert.equal(FS_TOOL_LIMITS.maxFileSize, 50 * 1024 * 1024);
  assert.equal(FS_TOOL_LIMITS.maxDataUrlSize, 10 * 1024 * 1024);
  assert.equal(FS_TOOL_LIMITS.maxScanEntries, 2000);
  assert.equal(FS_TOOL_LIMITS.maxMatches, 200);
  assert.equal(FS_TOOL_LIMITS.readTimeoutMs, 30000);

  const dataUrlTooBig = await executeFsTool(
    'read_file',
    { path: 'big.txt', mode: 'data_url' },
    context,
    'fs/read_file',
    { ...FS_TOOL_LIMITS, maxDataUrlSize: 8 },
  );
  assert.equal(dataUrlTooBig.success, false);
  assert.match(dataUrlTooBig.error, /File too large for Data URL: 64 bytes \(max: 8\)/);
});

test('9. 无根守卫（既不 taskContext 也不 userId）', async () => {
  const result = await executeFsTool('read_file', { path: 'a.txt' }, {}, 'fs/read_file');
  assert.equal(result.success, false);
  assert.match(result.error, /No workspace directory/);
  assert.equal(result.toolId, 'read_file');
  assert.equal(result.toolName, 'fs/read_file');
  assert.equal(typeof result.duration, 'number');

  const relativeTaskRoot = await executeFsTool(
    'read_file',
    { path: 'a.txt' },
    { taskContext: { absolute_workspace_path: 'relative/dir' } },
    'fs/read_file',
  );
  assert.equal(relativeTaskRoot.success, false);
  assert.match(relativeTaskRoot.error, /No workspace directory/);
});

test('10. grep 语义：matchCount 全量、matches 截断标 truncated、ENOENT 沿用现状', async (t) => {
  const { root, context } = makeWorkspace(t);
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'a.txt'), 'needle one\nneedle two\nneedle three\n');

  const full = await executeFsTool('grep', { pattern: 'needle', path: '.' }, context, 'fs/grep');
  assert.equal(full.success, true, JSON.stringify(full.error));
  assert.equal(full.data.matchCount, 3);
  assert.equal(full.data.matches.length, 3);
  assert.equal(full.data.truncated, undefined);

  const capped = await executeFsTool(
    'grep',
    { pattern: 'needle', path: '.' },
    context,
    'fs/grep',
    { ...FS_TOOL_LIMITS, maxMatches: 1 },
  );
  assert.equal(capped.success, true, JSON.stringify(capped.error));
  assert.equal(capped.data.matchCount, 3, 'matchCount 必须是全量命中数');
  assert.equal(capped.data.matches.length, 1);
  assert.equal(capped.data.truncated, true);

  const missing = await executeFsTool('grep', { pattern: 'x', path: 'nope' }, context, 'fs/grep');
  assert.equal(missing.success, false);
  assert.match(missing.error, /ENOENT/);
});

test('11. 写类工具不加超时、info 的 hash 可用', async (t) => {
  const { root, context } = makeWorkspace(t);

  const write = await executeFsTool(
    'write_file',
    { path: 'h.txt', content: 'abc' },
    context,
    'fs/h',
    { ...FS_TOOL_LIMITS, readTimeoutMs: 1 },
  );
  assert.equal(write.success, true, JSON.stringify(write.error));

  const appended = await executeFsTool(
    'action',
    { operation: 'copy', source: 'h.txt', destination: 'h2.txt' },
    context,
    'fs/action',
    { ...FS_TOOL_LIMITS, readTimeoutMs: 1 },
  );
  assert.equal(appended.success, true, JSON.stringify(appended.error));

  const info = await executeFsTool(
    'info',
    { path: 'h.txt', hash: 'sha256' },
    context,
    'fs/info',
  );
  assert.equal(info.success, true, JSON.stringify(info.error));
  assert.equal(info.data.hash.algorithm, 'sha256');
  assert.equal(info.data.hash.hash, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

  const timedOut = await executeFsTool(
    'read_file',
    { path: 'h.txt' },
    context,
    'fs/read_file',
    { ...FS_TOOL_LIMITS, readTimeoutMs: 0.01 },
  );
  // 读类超时可读性依赖真实时序：允许成功或在慢机上返回超时，但不能变成其它错误
  if (!timedOut.success) {
    assert.match(timedOut.error, /Tool timed out after 0\.01ms/);
  }
});
