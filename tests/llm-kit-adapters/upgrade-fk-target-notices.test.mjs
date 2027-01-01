/**
 * issue #1332：孤立行导致「跳过补外键」的可见性出口 —— 纯函数测试（**不需要数据库**，CI 必跑）。
 *
 * 钉的格：
 *   ① formatFkTargetNotices([]) ⇒ 空字符串（没有 notices 就不该打印任何段落）。
 *   ② 2 条 notices ⇒ 逐条含 `table.column → refTable.refColumn` 与孤立行数，且**整串逐字**相等
 *      （钉具体字面期望，不写 `includes('1')` 这种谁都能过的断言）。
 *   ③ 12 条 + max=10 ⇒ 恰好列 10 条，再加一条「另有 2 条」汇总；第 11/12 条不许被列出来。
 *   ④ allFkTargetLists() ⇒ 长度等于四份清单并集去重后的条数；每条五个字段非空；同一 name 不重复。
 *
 * 跑法：node --test tests/llm-kit-adapters/upgrade-fk-target-notices.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// upgrade-database.js 在模块加载时就读 DB_CONFIG；本文件一条 SQL 都不发，占位值不必真实存在。
process.env.DB_USER ??= 'static-no-db';
process.env.DB_PASSWORD ??= 'static-no-db';
process.env.DB_NAME ??= 'static-no-db';

const {
  allFkTargetLists,
  formatFkTargetNotices,
  TARGET_FKS_1326,
  EXTENSION_TABLE_FKS,
  ATTACHMENTS_CREATED_BY_FK,
  DOC_REBUILD_FKS,
} = await import('../../scripts/upgrade-database.js');

test('formatFkTargetNotices：notices 为空 ⇒ 空字符串（不打印段落）', () => {
  assert.equal(formatFkTargetNotices([]), '');
  assert.equal(formatFkTargetNotices(undefined), '');
  assert.equal(formatFkTargetNotices(null), '');
});

test('formatFkTargetNotices：2 条 ⇒ 逐条 table.column → refTable.refColumn 与孤立行数（逐字期望）', () => {
  const notices = [
    {
      table: 'app_contract_mgr_compares',
      column: 'row_id',
      refTable: 'app_contract_mgr_records',
      refColumn: 'id',
      orphans: 3,
    },
    {
      table: 'attachments',
      column: 'created_by',
      refTable: 'users',
      refColumn: 'id',
      orphans: 1,
    },
  ];
  assert.equal(
    formatFkTargetNotices(notices),
    'app_contract_mgr_compares.row_id → app_contract_mgr_records.id (orphans: 3)\n'
      + 'attachments.created_by → users.id (orphans: 1)',
  );
});

test('formatFkTargetNotices：12 条 + max=10 ⇒ 列 10 条 + 「另有 2 条」汇总，不列全 12 条', () => {
  const notices = Array.from({ length: 12 }, (_, i) => ({
    table: `t_probe_${i}`,
    column: `c_probe_${i}`,
    refTable: 'p_probe',
    refColumn: 'id',
    orphans: i + 1,
  }));
  const out = formatFkTargetNotices(notices, 10);
  const lines = out.split('\n');

  assert.equal(lines.length, 11, `应恰好 10 条明细 + 1 条汇总，实得 ${lines.length} 行`);
  assert.equal(lines[0], 't_probe_0.c_probe_0 → p_probe.id (orphans: 1)');
  assert.equal(lines[9], 't_probe_9.c_probe_9 → p_probe.id (orphans: 10)');
  assert.equal(lines[10], '另有 2 条同类未列', `汇总行逐字期望不符，实得：${lines[10]}`);
  // #1335 评审：汇总行不许再给「跑 --dry-run 看全量」的空承诺（CLI 本身就是该入口且同样只列 10 条）。
  assert.ok(!out.includes('--dry-run'), '汇总行不得承诺“跑 --dry-run 看全量”');

  // 不许列全 12 条：第 11/12 条的列名不得出现在输出里
  assert.ok(!out.includes('t_probe_10'), 'max=10 时第 11 条不该被列出来');
  assert.ok(!out.includes('t_probe_11'), 'max=10 时第 12 条不该被列出来');
});

test('allFkTargetLists：四份清单并集去重后的条数、五字段非空、同一 name 不重复', () => {
  const merged = allFkTargetLists();
  // #1332 five：第 ⑤ 步的 10 条目标外键（DOC_REBUILD_FKS）也注册进可见性扫描清单。
  const source = [...TARGET_FKS_1326, ...EXTENSION_TABLE_FKS, ATTACHMENTS_CREATED_BY_FK, ...DOC_REBUILD_FKS];
  const dedup = new Set(source.map((fk) => `${fk.name}|${fk.table}|${fk.column}`));
  assert.equal(merged.length, dedup.size, '长度必须等于四份清单按 name+table+column 去重后的条数');

  const names = merged.map((fk) => fk.name);
  assert.equal(new Set(names).size, names.length, '同一 name 不许重复出现');
  for (const fk of merged) {
    for (const field of ['name', 'table', 'column', 'refTable', 'refColumn']) {
      assert.ok(
        typeof fk[field] === 'string' && fk[field].trim() !== '',
        `${fk.name || '<无名>'}: 字段 ${field} 必须是非空字符串`,
      );
    }
  }
});
