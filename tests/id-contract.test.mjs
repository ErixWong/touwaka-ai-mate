// 有序 id 生成器（`lib/id.js`）的形状 / 单调 / 前缀登记表判据（工单 #1326 切片 1）。
//
// 【为什么值得单列一份】生成器是「新 id 必带类型前缀 + 有序」这两条本仓纪律的**唯一运行时载体**，
// 今天没有真库依赖 ⇒ 判据留在单元档；列宽与基线 DDL 的对账在切片 2（加宽迁移 + init/upgrade 双侧一致护栏）落。
//
// 【注入什么变异会红】
//   M-a：`newId()` 里把 `increment(state.digits)` 换成「每次重新随机」 ⇒ 第 3 格红
//        （同一毫秒内字典序不再等于生成序）。
//   M-b：时钟回拨分支把 `state.ms += 1` 换成 `state.ms = Date.now()`（文件头保证 2 点名的错法）
//        ⇒ 第 4 格红（回拨后生成的 id 比上一条小）。
//   M-c：`prefixOf()` 未登记时退回「无前缀」而不是抛 ⇒ 第 1 格红（前缀纪律退化成口头纪律）。
//   M-d：随机段退回裸 `byte % ID_BASE`（取模偏置） ⇒ 本档不直接红，但第 6 格工位断言仍会暴露
//        主体被写坏；偏置本身由形状格 + `ID_BASE === 31` 钉住来源。
//   M-e：时间戳段改成「字符替换式混淆」而非进制转换 ⇒ 第 3 格红（同刻不保序）。
//   M-f：把 `ID_SLOT_ENV` 从 `TOUWAKA_ID_SLOT` 改掉、或工位没编进主体 ⇒ 第 6 格红。
import test from 'node:test';
import assert from 'node:assert/strict';

import Utils from '../lib/utils.js';
import {
  ID_BASE,
  ID_BODY_LENGTH,
  ID_MAX_LENGTH,
  ID_PREFIXES,
  ID_BODY_PATTERN_SOURCE,
  SAFE_CHARS,
  newId,
  prefixOf,
  looksLikeOrderedId,
  looksLikeLegacyId,
  resetIdStateForTests,
} from '../lib/id.js';

test('未登记的类别拿不到前缀 —— 「新 id 必带类型前缀」是结构性的，不是口头纪律', () => {
  // 既有前缀不许漂（工单点名这两条要在册、值不变）。
  assert.equal(prefixOf('note_record'), 'nr');
  assert.equal(prefixOf('app_tick_run'), 'tkr');
  assert.throws(() => prefixOf('no_such_kind'), /前缀未登记/,
    '新表没在 ID_PREFIXES 登记就该抛：退化成无前缀 = 纪律静默消失');
  assert.throws(() => newId('no_such_kind'), /前缀未登记/);
});

test('生成的 id 形状 = `att_` + 定长 20 字符安全集，总长不超列宽 32；新/旧形态各自可辨', () => {
  resetIdStateForTests();
  const id = newId('attachment');
  const shape = /^att_[23456789abcdefghjkmnpqrstuvwxyz]{20}$/;
  assert.match(id, shape, `实得 ${id}`);
  assert.equal(id.length, 'att'.length + 1 + ID_BODY_LENGTH);
  assert.ok(id.length <= ID_MAX_LENGTH, '超过列宽会被数据库截断，必须在这里就抛');
  assert.ok(id.length === 24);
  assert.ok(looksLikeOrderedId(id), 'looksLikeOrderedId 要认得自己产出的新形态');
  assert.ok(!looksLikeOrderedId('00000000-0000-4000-8000-000000000000'), 'uuid 不是有序 id 形态');
  assert.ok(!looksLikeOrderedId(Utils.newID(20)), '裸 20 字符（无 `前缀_`）不是新形态');
  // 旧形态：恰好 20 字符、纯安全集、无下划线 —— 认旧不认新。
  assert.ok(looksLikeLegacyId(Utils.newID(20)), 'looksLikeLegacyId 要认得 Utils.newID(20) 的旧形态');
  assert.ok(!looksLikeLegacyId(id), '有序 id 带 `att_` 与下划线，不是旧形态');
  // 本仓刻意不加列上 shape CHECK（#1326 裁决 5：存量库里 20 裸 ID 与 36 位客户端 UUID 并存），
  // 所以这条字面期望就是形状的唯一钉：字符集或宽度漂了，只有这里会红。
  assert.equal(ID_BODY_PATTERN_SOURCE, '[23456789abcdefghjkmnpqrstuvwxyz]{20}',
    '字符集/宽度漂了 ⇒ 与已写出的存量 id 不再同一形状（新写与旧写从此对不上账）');
});

test('同进程同一毫秒内严格递增且无重复（等价于「字典序 = 生成序」）', () => {
  resetIdStateForTests();
  const frozen = 1_800_000_000_000;
  const real = Date.now;
  Date.now = () => frozen;
  try {
    const ids = Array.from({ length: 2000 }, () => newId('attachment'));
    const sorted = [...ids].sort();
    assert.deepEqual(ids, sorted, '同一毫秒内的产出必须是字典序递增的（时间戳段进制转换 + 低位进位）');
    assert.equal(new Set(ids).size, 2000, '同一毫秒内不许重号');
  } finally {
    Date.now = real;
  }
});

test('时钟回拨不倒退：状态时间戳只许抬，不许拉回 Date.now()', () => {
  resetIdStateForTests();
  const real = Date.now;
  let clock = 1_900_000_000_000;
  Date.now = () => clock;
  try {
    const before = newId('attachment');
    clock -= 5_000;                       // NTP 回拨 5 秒
    const after = newId('attachment');
    assert.ok(after > before, `回拨后生成的 id 必须仍然更大（before=${before} after=${after}）`);
    clock += 60_000;                      // 回到未来：正常换毫秒
    const later = newId('attachment');
    assert.ok(later > after, '跨毫秒也要严格递增');
  } finally {
    Date.now = real;
  }
});

test('前缀登记表自检：恰 65 条、前缀互不撞、形状合法、长度装得下、核心 kind 逐一在册', () => {
  const entries = Object.entries(ID_PREFIXES);
  assert.equal(entries.length, 65, `登记表 ${entries.length} 条，契约现验为 65 条（note_version/note_share_link/note_transaction 三表不存在已删；apps/els 删除后 7 个 els 前缀已删）`);
  const seen = new Map();
  for (const [kind, prefix] of entries) {
    assert.match(prefix, /^[a-z]{2,5}$/, `${kind} 的前缀形态非法（应为 2..5 位小写字母）：${prefix}`);
    assert.ok(prefix.length + 1 + ID_BODY_LENGTH <= ID_MAX_LENGTH,
      `${kind} 的前缀太长，装不下 varchar(${ID_MAX_LENGTH})：${prefix} + _ + ${ID_BODY_LENGTH}`);
    const clash = seen.get(prefix);
    assert.equal(clash, undefined, `前缀 ${prefix} 被 ${clash} 与 ${kind} 同时占用 ⇒ 前缀不再能区分类型`);
    seen.set(prefix, kind);
  }
  assert.equal(ID_BASE, 31, '进制漂了 ID_BODY_PATTERN_SOURCE 与字符集就会各说各话');
  // 契约钉住的核心 kind 逐一在册（缺一即前缀账不完整）。
  for (const kind of [
    'user', 'expert', 'task', 'topic', 'chat_message', 'chat_request', 'provider', 'ai_model',
    'skill', 'department', 'position', 'attachment', 'mini_app_row', 'document', 'document_revision',
    'note_record', 'agent_round', 'agent_transcript_round', 'mcp_server',
    'app_tick_run', 'app_enterprise',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(ID_PREFIXES, kind), `核心 kind 未登记：${kind}`);
  }
});

test('工位：来自 TOUWAKA_ID_SLOT，编进主体第 10 字符；非法值抛 TypeError；缺省 0', () => {
  const saved = process.env.TOUWAKA_ID_SLOT;
  try {
    // 缺省 = 工位 0。
    delete process.env.TOUWAKA_ID_SLOT;
    resetIdStateForTests();
    const d0 = newId('attachment');
    const body0 = d0.slice(prefixOf('attachment').length + 1);
    assert.equal(body0[9], SAFE_CHARS[0], `缺省工位字符应为 SAFE_CHARS[0]=${SAFE_CHARS[0]}，实得 ${body0[9]}`);

    // 显式工位 5。
    process.env.TOUWAKA_ID_SLOT = '5';
    resetIdStateForTests();
    const d5 = newId('attachment');
    const body5 = d5.slice(prefixOf('attachment').length + 1);
    assert.equal(body5[9], SAFE_CHARS[5], `工位 5 字符应为 SAFE_CHARS[5]=${SAFE_CHARS[5]}，实得 ${body5[9]}`);

    // 非法值 ⇒ TypeError。
    for (const bad of ['abc', '31', '-1']) {
      process.env.TOUWAKA_ID_SLOT = bad;
      assert.throws(() => newId('attachment'), TypeError, `TOUWAKA_ID_SLOT=${bad} 应抛 TypeError`);
    }

    // 同一毫秒下工位 0 与工位 1 产出不同值。
    const real = Date.now;
    const frozen = 1_800_000_000_000;
    Date.now = () => frozen;
    try {
      process.env.TOUWAKA_ID_SLOT = '0';
      resetIdStateForTests();
      const a0 = newId('attachment');
      process.env.TOUWAKA_ID_SLOT = '1';
      resetIdStateForTests();
      const a1 = newId('attachment');
      assert.notEqual(a0, a1, '同毫秒下工位 0 与工位 1 必须产出不同值');
    } finally {
      Date.now = real;
    }
  } finally {
    // 还原环境，别污染其他测试文件。
    if (saved === undefined) delete process.env.TOUWAKA_ID_SLOT;
    else process.env.TOUWAKA_ID_SLOT = saved;
    resetIdStateForTests();
  }
});
