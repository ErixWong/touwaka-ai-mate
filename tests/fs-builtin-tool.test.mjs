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
import { getDefaultWorkspaceAbsolutePath } from '../lib/paths.js';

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

// ---------------------------------------------------------------------------
// 评审补修（copilot readonly）：阻塞 1 user_id / 阻塞 2 grep 进 worker / 非阻塞 1-3
// ---------------------------------------------------------------------------

test('12. resolveRoot 认 user_id（真实默认工作区 + chat-service 的 context 形状）', async (t) => {
  // 默认工作区走 getWorkspaceRoot()（= <data>/work/<userId>/temp），造不了 tmpdir，
  // 就用真路径 + 真临时 userId，收尾只删这个临时 user 目录，不污染仓库 data/work。
  const userId = `fs-builtin-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const root = getDefaultWorkspaceAbsolutePath(userId);
  fs.mkdirSync(root, { recursive: true });
  t.after(() => {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  });

  // lib/chat-service.js:2418 构造的是 user_id，internal.controller.js 还会传 taskContext: null
  const context = { user_id: userId, taskContext: null };

  const write = await executeFsTool('write_file', { path: 'uid.txt', content: 'via user_id\n' }, context, 'fs/write_file');
  assert.equal(write.success, true, JSON.stringify(write.error));
  assert.ok(write.data.path.startsWith(root + path.sep), `落盘不在默认工作区：${write.data.path}`);
  assert.ok(fs.existsSync(path.join(root, 'uid.txt')));

  const read = await executeFsTool('read_file', { path: 'uid.txt' }, context, 'fs/read_file');
  assert.equal(read.success, true, JSON.stringify(read.error));
  assert.equal(read.data.content, 'via user_id\n');

  // grep 的路径校验在主进程，同样必须认 user_id
  const found = await executeFsTool('grep', { pattern: 'via', path: '.' }, context, 'fs/grep');
  assert.equal(found.success, true, JSON.stringify(found.error));
  assert.equal(found.data.matchCount, 1);

  // camelCase 老调用方不能退化
  const camel = await executeFsTool('read_file', { path: 'uid.txt' }, { userId, taskContext: null }, 'fs/read_file');
  assert.equal(camel.success, true, JSON.stringify(camel.error));
});

test('13. ReDoS 被 worker 硬杀（阻塞 2 核心判据）', async (t) => {
  const { root, context } = makeWorkspace(t);
  // 纯 'a' * 40000 对 `(a+)+$` 是**能匹配**的（不炸，实测 65ms），必须在尾部补一个
  // 不可能的字符才会触发灾难性回溯；所以这里写 40000 个 'a' 再加一个 'b'。
  fs.writeFileSync(path.join(root, 'redos.txt'), 'a'.repeat(40000) + 'b');

  const started = Date.now();
  const result = await executeFsTool(
    'grep',
    { pattern: '(a+)+$', use_regex: true, path: '.' },
    context,
    'fs/grep',
    { ...FS_TOOL_LIMITS, readTimeoutMs: 500 },
  );
  const elapsed = Date.now() - started;
  t.diagnostic(`[ReDoS] readTimeoutMs=500 → success=${result.success} elapsed=${elapsed}ms error=${result.error}`);

  assert.equal(result.success, false);
  assert.match(result.error, /Tool timed out/);
  assert.ok(elapsed < 5000, `ReDoS 没被掐断：耗时 ${elapsed}ms`);

  // 超时路径不能泄漏 worker：后续 grep 仍可用（进程能自然退出由本文件整体把关）
  const after = await executeFsTool('grep', { pattern: 'aaa', path: 'redos.txt' }, context, 'fs/grep');
  assert.equal(after.success, true, JSON.stringify(after.error));
  assert.equal(after.data.matchCount, 1);

  // 静态守卫：匹配逻辑必须真的已搬出主进程
  const toolSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'fs-tool.js'), 'utf-8');
  assert.ok(toolSrc.includes('worker_threads'), 'grep 必须在 worker_threads 里跑');
  assert.ok(!toolSrc.includes('matchAll'), '用户正则的匹配不得留在主进程');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'lib', 'fs-grep-worker.js')));
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'lib', 'fs-grep-core.js')));

  // worker 不能把 sandbox-fs / paths 拖进去（路径校验的唯一权威在主进程）；
  // 查 import 语句而不是子串，否则注释里提到文件名会误报。
  const coreSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'fs-grep-core.js'), 'utf-8');
  assert.ok(
    !/from\s+'\.\/(sandbox-fs|paths)\.js'/.test(coreSrc),
    'fs-grep-core 不得 import sandbox-fs / paths',
  );
});

test('14. grep 正常路径（worker 里非正则 / 正则各一）', async (t) => {
  const { root, context } = makeWorkspace(t);
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'a.txt'), 'Needle one\nneedle two\nnothing\n');
  fs.writeFileSync(path.join(root, 'sub', 'b.log'), 'needle in a haystack\n');

  const literal = await executeFsTool('grep', { pattern: 'needle', path: '.' }, context, 'fs/grep');
  assert.equal(literal.success, true, JSON.stringify(literal.error));
  assert.equal(literal.data.matchCount, 3, 'ignore_case 默认 true，Needle 也算命中');
  assert.equal(literal.data.matches.length, 3);
  assert.equal(literal.data.truncated, undefined);
  assert.ok(literal.data.matches.every(m => m.matches.length === 1));

  const regex = await executeFsTool(
    'grep',
    { pattern: 'needle \\w+', use_regex: true, ignore_case: false, path: '.' },
    context,
    'fs/grep',
  );
  assert.equal(regex.success, true, JSON.stringify(regex.error));
  assert.equal(regex.data.matchCount, 2);
  assert.deepEqual(
    regex.data.matches.map(m => m.matches[0]).sort(),
    ['needle in', 'needle two'],
  );
  assert.ok(regex.data.matches.every(m => m.file.startsWith(path.join(root, 'sub'))));
});

test('15. file_pattern 的 glob 先转义元字符（*.txt 不匹配 axtxt）', async (t) => {
  const { root, context } = makeWorkspace(t);
  fs.writeFileSync(path.join(root, 'a.txt'), 'needle\n');
  fs.writeFileSync(path.join(root, 'axtxt'), 'needle\n');
  fs.writeFileSync(path.join(root, 'a.txt.bak'), 'needle\n');
  fs.writeFileSync(path.join(root, 'x.md'), 'needle\n');

  const star = await executeFsTool('grep', { pattern: 'needle', file_pattern: '*.txt', path: '.' }, context, 'fs/grep');
  assert.equal(star.success, true, JSON.stringify(star.error));
  assert.equal(star.data.matchCount, 1, '*.txt 不能匹配 axtxt / a.txt.bak');
  assert.equal(path.basename(star.data.matches[0].file), 'a.txt');

  // 字面 a.txt：未转义时正则会把它当成 a<任意字符>txt
  const dot = await executeFsTool('grep', { pattern: 'needle', file_pattern: 'a.txt', path: '.' }, context, 'fs/grep');
  assert.equal(dot.data.matchCount, 1);
  assert.equal(path.basename(dot.data.matches[0].file), 'a.txt');

  // ? 仍是单字符通配（转义只能盖掉元字符，不能把 glob 能力也抹掉）
  const qm = await executeFsTool('grep', { pattern: 'needle', file_pattern: '?.md', path: '.' }, context, 'fs/grep');
  assert.equal(qm.data.matchCount, 1);
  assert.equal(path.basename(qm.data.matches[0].file), 'x.md');
});

test('16. grep 同一行多次命中的口径（照技能版现状：按命中行计数）', async (t) => {
  const { root, context } = makeWorkspace(t);
  fs.writeFileSync(path.join(root, 'm.txt'), 'needle needle needle\ntail\n');

  const regex = await executeFsTool('grep', { pattern: 'needle', use_regex: true, path: '.' }, context, 'fs/grep');
  assert.equal(regex.success, true, JSON.stringify(regex.error));
  assert.equal(regex.data.matchCount, 1, 'matchCount 按命中行 push，不是按命中次数（技能版现状，勿改语义）');
  assert.equal(regex.data.matches.length, 1);
  assert.equal(regex.data.matches[0].line, 1);
  assert.deepEqual(regex.data.matches[0].matches, ['needle', 'needle', 'needle']);

  const literal = await executeFsTool('grep', { pattern: 'needle', path: '.' }, context, 'fs/grep');
  assert.equal(literal.data.matchCount, 1);
  assert.deepEqual(literal.data.matches[0].matches, ['needle'], '非正则只回一个命中串（技能版现状）');
});

test('17. 默认 maxMatches 上限是 200（技能版 100，本实现有意放宽）', async (t) => {
  const { root, context } = makeWorkspace(t);
  fs.writeFileSync(path.join(root, 'many.txt'), Array.from({ length: 205 }, (_, i) => `hit ${i}`).join('\n'));

  const result = await executeFsTool('grep', { pattern: 'hit', path: '.' }, context, 'fs/grep');
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.equal(result.data.matchCount, 205, 'matchCount 必须全量');
  assert.equal(result.data.matches.length, 200, '默认上限 200（有意取值，见 FS_TOOL_LIMITS 注释）');
  assert.equal(result.data.truncated, true);
  assert.equal(FS_TOOL_LIMITS.maxMatches, 200);
});

test('18. list_files 非递归 / 递归 + 扫描上限可注入', async (t) => {
  const { root, context } = makeWorkspace(t);
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'a.txt'), 'aa\n');
  fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'bb\n');

  const flat = await executeFsTool('list_files', { path: '.' }, context, 'fs/list_files');
  assert.equal(flat.success, true, JSON.stringify(flat.error));
  assert.equal(flat.data.recursive, false);
  assert.deepEqual(flat.data.items.map(i => i.path).sort(), ['a.txt', 'sub']);
  assert.equal(flat.data.totalItems, 2);
  assert.equal(flat.data.items.find(i => i.name === 'a.txt').size, 3);
  assert.equal(flat.data.truncated, undefined);

  const deep = await executeFsTool('list_files', { path: '.', recursive: true }, context, 'fs/list_files');
  assert.equal(deep.success, true, JSON.stringify(deep.error));
  assert.equal(deep.data.recursive, true);
  assert.equal(deep.data.totalItems, 3);
  assert.deepEqual(deep.data.items.map(i => i.path).sort(), ['a.txt', 'sub', 'sub/b.txt']);

  const capped = await executeFsTool(
    'list_files',
    { path: '.', recursive: true },
    context,
    'fs/list_files',
    { ...FS_TOOL_LIMITS, maxScanEntries: 1 },
  );
  assert.equal(capped.success, true, JSON.stringify(capped.error));
  assert.equal(capped.data.truncated, true);
  assert.equal(capped.data.scanLimit, 1);
});

test('19. replace_in_file 与 edit_lines（insert / delete）', async (t) => {
  const { root, context } = makeWorkspace(t);
  const file = path.join(root, 'r.txt');
  fs.writeFileSync(file, 'foo bar foo\nkeep\n');

  const replaced = await executeFsTool('replace_in_file', { path: 'r.txt', old: 'foo', new: 'X' }, context, 'fs/replace_in_file');
  assert.equal(replaced.success, true, JSON.stringify(replaced.error));
  assert.equal(replaced.data.replacements, 2);
  assert.equal(fs.readFileSync(file, 'utf-8'), 'X bar X\nkeep\n');

  // 字面匹配、不做正则：old 里的元字符按字面处理
  const literal = await executeFsTool('replace_in_file', { path: 'r.txt', old: 'X bar X', new: 'a.b' }, context, 'fs/replace_in_file');
  assert.equal(literal.success, true, JSON.stringify(literal.error));
  assert.equal(literal.data.replacements, 1);
  assert.equal(fs.readFileSync(file, 'utf-8'), 'a.b\nkeep\n');

  const missing = await executeFsTool('replace_in_file', { path: 'gone.txt', old: 'a', new: 'b' }, context, 'fs/replace_in_file');
  assert.equal(missing.success, false);
  assert.match(missing.error, /^File not found: /);

  const inserted = await executeFsTool(
    'edit_lines',
    { path: 'r.txt', operation: 'insert', line: 1, content: 'top' },
    context,
    'fs/edit_lines',
  );
  assert.equal(inserted.success, true, JSON.stringify(inserted.error));
  assert.equal(inserted.data.insertedAtLine, 1);
  // totalLines 含尾部换行产生的空尾行（split('\n') 口径，与 read_file 一致）
  assert.equal(inserted.data.totalLines, 4);
  assert.equal(fs.readFileSync(file, 'utf-8'), 'top\na.b\nkeep\n');

  const deleted = await executeFsTool(
    'edit_lines',
    { path: 'r.txt', operation: 'delete', line: 2, end_line: 2 },
    context,
    'fs/edit_lines',
  );
  assert.equal(deleted.success, true, JSON.stringify(deleted.error));
  assert.equal(deleted.data.deletedLines, 1);
  assert.equal(deleted.data.deletedContent, 'a.b');
  assert.equal(deleted.data.totalLines, 3);
  assert.equal(fs.readFileSync(file, 'utf-8'), 'top\nkeep\n');
});

test('20. action：copy / move / delete / create_dir', async (t) => {
  const { root, context } = makeWorkspace(t);
  fs.writeFileSync(path.join(root, 'src.txt'), 'payload\n');

  const copied = await executeFsTool(
    'action',
    { operation: 'copy', source: 'src.txt', destination: 'dst/copy.txt' },
    context,
    'fs/action',
  );
  assert.equal(copied.success, true, JSON.stringify(copied.error));
  assert.equal(copied.data.operation, 'copy');
  assert.ok(fs.existsSync(path.join(root, 'dst', 'copy.txt')));
  assert.ok(fs.existsSync(path.join(root, 'src.txt')), 'copy 后源文件必须仍在');

  const moved = await executeFsTool(
    'action',
    { operation: 'move', source: 'dst/copy.txt', destination: 'moved.txt' },
    context,
    'fs/action',
  );
  assert.equal(moved.success, true, JSON.stringify(moved.error));
  assert.equal(moved.data.operation, 'move');
  assert.ok(!fs.existsSync(path.join(root, 'dst', 'copy.txt')));
  assert.equal(fs.readFileSync(path.join(root, 'moved.txt'), 'utf-8'), 'payload\n');

  const created = await executeFsTool('action', { operation: 'create_dir', path: 'newdir/deep' }, context, 'fs/action');
  assert.equal(created.success, true, JSON.stringify(created.error));
  assert.equal(created.data.created, true);
  assert.ok(fs.statSync(path.join(root, 'newdir', 'deep')).isDirectory());

  const again = await executeFsTool('action', { operation: 'create_dir', path: 'newdir/deep' }, context, 'fs/action');
  assert.equal(again.success, true, JSON.stringify(again.error));
  assert.equal(again.data.created, false, '已存在时不报错，只返回 created=false');
  assert.match(again.data.message, /already exists/);

  const deletedDir = await executeFsTool('action', { operation: 'delete', path: 'newdir' }, context, 'fs/action');
  assert.equal(deletedDir.success, true, JSON.stringify(deletedDir.error));
  assert.equal(deletedDir.data.type, 'directory');
  assert.ok(!fs.existsSync(path.join(root, 'newdir')), '目录递归删除');

  const deletedFile = await executeFsTool('action', { operation: 'delete', path: 'moved.txt' }, context, 'fs/action');
  assert.equal(deletedFile.success, true, JSON.stringify(deletedFile.error));
  assert.equal(deletedFile.data.type, 'file');
  assert.ok(!fs.existsSync(path.join(root, 'moved.txt')));

  const missing = await executeFsTool('action', { operation: 'delete', path: 'nope.txt' }, context, 'fs/action');
  assert.equal(missing.success, false);
  assert.match(missing.error, /Path not found/);
});
