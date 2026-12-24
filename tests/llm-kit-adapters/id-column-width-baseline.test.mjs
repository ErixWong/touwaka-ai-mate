/**
 * issue #1326 切片 2：id 列宽基线护栏（**纯静态，不连数据库**）
 *
 * 背景：`lib/id.js` 生成 `<前缀>_<20 字符主体>`（24–25 字符），要求所有 id 类列至少
 * VARCHAR(32)。本文件把三件事钉死，防止「列宽 32」和「生成器上限」再次漂移：
 *
 *   格 1：三处建表源（scripts/init-database.js、scripts/upgrade-database.js、
 *         apps/<app>/migrations/<file>.js）里所有 id 类列（`id` 或 `*_id`）声明宽度必须 ≥ 32，
 *         残留（仍 <32 的）**恰好等于**显式 allowlist，多一个就红并点名是哪一列。
 *         —— 注入变异：把某张表的 `attachment_id VARCHAR(32)` 改回 `VARCHAR(20)` → 格 1 红。
 *   格 2：32 列清单必须同时被新增的幂等加宽步骤 `MODIFY COLUMN` 覆盖 —— 「已装库能升」
 *         不是空话。删掉 WIDEN_ID_COLUMNS 里任一列、或删掉 `MODIFY COLUMN` /
 *         FOREIGN_KEY_CHECKS 恢复，都会让格 2 红。
 *         —— 注入变异：从 WIDEN_ID_COLUMNS 删一行 → 与 EXPECTED_WIDEN_COLUMNS 差集非空 → 红。
 *   格 3：`lib/id.js` 的 `ID_MAX_LENGTH === 32`，且最长前缀 + 1（分隔符 `_`）+ 20（主体）
 *         ≤ 32 —— 把「列宽」与「生成器上限」钉成同一件事。
 *         —— 注入变异：把 ID_MAX_LENGTH 改成 24，或加一个 >11 字符的前缀 → 格 3 红。
 *
 * 本文件刻意不连库（无凭据的 CI 也一定真跑）。真库验证（information_schema 全 32、
 * FK 两端等宽、外键关闭下无孤儿行、app_tick_run.id 变 varchar）写在工单交付里。
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

// upgrade-database.js 在**模块加载时**就读 DB_CONFIG，因此必须先塞好占位值；
// 本文件一条 SQL 都不发，占位值不需要真实存在（与 init-database-baseline.test.mjs 同一手法）。
process.env.DB_USER ??= 'static-no-db';
process.env.DB_PASSWORD ??= 'static-no-db';
process.env.DB_NAME ??= 'static-no-db';

import logger from '../../lib/logger.js';
for (const method of ['info', 'warn', 'error', 'debug']) {
  if (typeof logger[method] === 'function') logger[method] = () => {};
}

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (rel) => readFileSync(`${REPO_ROOT}${rel}`, 'utf-8');

const UPGRADE_SOURCE = read('scripts/upgrade-database.js');
const { WIDEN_ID_COLUMNS } = await import('../../scripts/upgrade-database.js');
const { ID_MAX_LENGTH, ID_PREFIXES, ID_BODY_LENGTH } = await import('../../lib/id.js');

/** 32 列清单（工单契约表逐条落账）：格 2 用它反向核对 WIDEN_ID_COLUMNS，二者必须完全相等。 */
const EXPECTED_WIDEN_COLUMNS = [
  'knowledge_bases.id',
  'departments.id',
  'departments.parent_id',
  'positions.id',
  'positions.department_id',
  'attachments.id',
  'kb_articles.id',
  'kb_articles.kb_id',
  'kb_sections.id',
  'kb_sections.article_id',
  'kb_sections.parent_id',
  'kb_paragraphs.id',
  'kb_paragraphs.section_id',
  'kb_tags.id',
  'kb_tags.kb_id',
  'kb_article_tags.article_id',
  'kb_article_tags.tag_id',
  'users.department_id',
  'users.position_id',
  'document_collections.department_id',
  'mini_app_files.attachment_id',
  'doc_ocr_images.attachment_id',
  'doc_ocr_results.main_markdown_attachment_id',
  'doc_ocr_results.raw_result_attachment_id',
  'doc_ocr_results.deliverables_manifest_attachment_id',
  'doc_ocr_results.middle_json_attachment_id',
  'doc_ocr_results.content_list_attachment_id',
  'doc_ocr_results.content_list_v2_attachment_id',
  'doc_ocr_results.model_json_attachment_id',
  'doc_ocr_results.image_manifest_attachment_id',
  'app_invoice_mgr_records.attachment_id',
  'app_tick_run.id',
];

/**
 * 显式豁免：这几列**故意**保持 <32，多一个就红。
 *   - 税号 seller_tax_id / buyer_tax_id：业务值列，不是 id（upgrade + install + uninstall 四处）。
 *   - attachments.source_id / attachment_token.source_id：后面有独立的 MODIFY 到 64 的步骤。
 */
const ALLOWLIST_NARROW_ID_COLUMNS = new Set([
  'app_invoice_mgr_rows.seller_tax_id',
  'app_invoice_mgr_rows.buyer_tax_id',
  'attachments.source_id',
  'attachment_token.source_id',
]);

/** 待扫的建表源：init + upgrade + 所有 app 的 install/uninstall 迁移。 */
function collectDdlSources() {
  const files = ['scripts/init-database.js', 'scripts/upgrade-database.js'];
  const appsDir = `${REPO_ROOT}apps`;
  if (existsSync(appsDir)) {
    for (const app of readdirSync(appsDir)) {
      const migDir = `${appsDir}/${app}/migrations`;
      if (!existsSync(migDir)) continue;
      for (const f of readdirSync(migDir)) {
        if (f.endsWith('.js')) files.push(`apps/${app}/migrations/${f}`);
      }
    }
  }
  return files.map((rel) => ({ rel, source: read(rel) }));
}

const ID_CLASS_COL = /^(?:id|[a-z0-9_]*_id)$/i;
const COL_DECL = /(?:^|[\s(,])`?([A-Za-z_][A-Za-z0-9_]*)`?\s+(?:VAR)?CHAR\(\s*(\d+)\s*\)/gi;
const TABLE_CTX = /(CREATE TABLE\s+(?:IF NOT EXISTS\s+)?|ALTER TABLE\s+)`?(\w+)`?/i;

/** 扫一个源文件里所有 id 类、宽度 <32 的列声明，按 `table.column` 归并（表名由 CREATE/ALTER 上下文推断）。 */
function findNarrowIdColumns(source) {
  const hits = new Map();
  let currentTable = null;
  for (const line of source.split('\n')) {
    const ctx = line.match(TABLE_CTX);
    if (ctx) currentTable = ctx[2];
    COL_DECL.lastIndex = 0;
    let m;
    while ((m = COL_DECL.exec(line)) !== null) {
      const col = m[1];
      const width = Number(m[2]);
      if (!ID_CLASS_COL.test(col) || width >= 32) continue;
      const key = `${currentTable ?? '(未知表)'}.${col}`;
      if (!hits.has(key)) hits.set(key, { key, width, line: line.trim() });
    }
  }
  return hits;
}

// ==================== 采集器自证（否则断言可能空转） ====================

test('采集器自证：扫到的是三处建表源、且 allowlist 那四列确实被采到（解析没漏）', () => {
  const sources = collectDdlSources();
  assert.ok(sources.length >= 4, `只扫到 ${sources.length} 个建表源，apps/*/migrations 可能没进去`);
  assert.ok(
    sources.some((s) => s.rel.startsWith('apps/')),
    '没扫到任何 apps/<app>/migrations/<file>.js，格 1 的税号 allowlist 就成了空断言',
  );
  const all = new Map();
  for (const { source } of sources) {
    for (const [key, v] of findNarrowIdColumns(source)) all.set(key, v);
  }
  // 采集器必须能看见 allowlist 里的税号列（否则「残留==allowlist」可能因采集空而假绿）
  assert.ok(all.has('app_invoice_mgr_rows.seller_tax_id'), '采集器漏了 seller_tax_id');
  assert.ok(all.has('app_invoice_mgr_rows.buyer_tax_id'), '采集器漏了 buyer_tax_id');
});

// ==================== 格 1：残留 <32 的 id 列必须恰好等于 allowlist ====================

test('格 1：三处建表源里 id 类列宽度 <32 的残留恰好等于 allowlist，多一个就红', () => {
  const residual = new Map();
  for (const { rel, source } of collectDdlSources()) {
    for (const [key, v] of findNarrowIdColumns(source)) {
      if (!residual.has(key)) residual.set(key, { ...v, files: [] });
      residual.get(key).files.push(rel);
    }
  }
  const residualKeys = [...residual.keys()].sort();
  const allowKeys = [...ALLOWLIST_NARROW_ID_COLUMNS].sort();

  const extra = residualKeys.filter((k) => !ALLOWLIST_NARROW_ID_COLUMNS.has(k));
  const missing = allowKeys.filter((k) => !residual.has(k));

  assert.deepEqual(
    extra,
    [],
    '出现了 allowlist 之外、宽度仍 <32 的 id 类列（#1326 未加宽，新装/升级库都会装不下 24–25 字符 id）：\n'
      + extra.map((k) => `  ${k} = ${residual.get(k).width} 字符  出处 ${residual.get(k).files.join(', ')}`).join('\n')
      + '\n要么把它加进 WIDEN_ID_COLUMNS + 建表基线，要么在 allowlist 里显式登记理由。',
  );
  assert.deepEqual(
    missing,
    [],
    `allowlist 里登记的列已不在 <32 残留中（已被加宽？那应从 allowlist 删掉）：${JSON.stringify(missing)}\n`
      + `当前残留：${JSON.stringify(residualKeys)}`,
  );
  // allowlist 形状自检：必须是税号/来源 id，别混进真 id 列
  for (const key of residualKeys) {
    if (ALLOWLIST_NARROW_ID_COLUMNS.has(key)) continue;
    assert.fail(`未登记：${key}`);
  }
  assert.ok(residualKeys.length === allowKeys.length, `残留数量 ${residualKeys.length} != allowlist ${allowKeys.length}`);
});

// ==================== 格 2：32 列必须都能被 upgrade 的幂等加宽步骤升到 32 ====================

test('格 2：upgrade 新增的幂等加宽步骤显式列出全部 32 列，且带 FOREIGN_KEY_CHECKS 恢复', () => {
  // (a) 期望清单 ↔ WIDEN_ID_COLUMNS 双向相等：删一列、加一列都会红。
  const fromStep = WIDEN_ID_COLUMNS.map((c) => `${c.table}.${c.column}`);
  assert.equal(WIDEN_ID_COLUMNS.length, 32, `WIDEN_ID_COLUMNS 应有 32 列，实际 ${WIDEN_ID_COLUMNS.length}`);
  assert.deepEqual(
    [...fromStep].sort(),
    [...EXPECTED_WIDEN_COLUMNS].sort(),
    'WIDEN_ID_COLUMNS 与工单契约的 32 列清单不一致：\n'
      + JSON.stringify(
        {
          onlyInStep: fromStep.filter((k) => !EXPECTED_WIDEN_COLUMNS.includes(k)),
          onlyInContract: EXPECTED_WIDEN_COLUMNS.filter((k) => !fromStep.includes(k)),
        },
        null,
        2,
      ),
  );

  // (b) 加宽步骤本体必须真的在源码里存在（不只是导出了一个数组）。
  assert.match(
    UPGRADE_SOURCE,
    /name:\s*'widen id columns to varchar\(32\) \(#1326\)'/,
    'upgrade-database.js 里缺少 #1326 的加宽迁移步骤',
  );
  // 逐列幂等：宽度 <32 才 ALTER，且真的发 MODIFY COLUMN。
  assert.match(UPGRADE_SOURCE, /MODIFY COLUMN \\`\$\{column\}\\` VARCHAR\(32\)/, '加宽步骤没有真的发 MODIFY COLUMN ... VARCHAR(32)');
  assert.match(UPGRADE_SOURCE, /CHARACTER_MAXIMUM_LENGTH < 32/, 'check 没有按宽度 <32 判定（非幂等）');

  // (c) FK 锁死：整步必须成对开关外键检查，且恢复在 finally 里（异常也恢复）。
  assert.match(UPGRADE_SOURCE, /SET FOREIGN_KEY_CHECKS = 0/, '加宽步骤没有先 SET FOREIGN_KEY_CHECKS = 0');
  assert.match(UPGRADE_SOURCE, /finally\s*\{[\s\S]*?SET FOREIGN_KEY_CHECKS = 1/, 'FOREIGN_KEY_CHECKS = 1 必须放在 finally 里，异常时也要恢复');

  // (d) 每一列都必须真的进入这张表：以 MODIFY 由 WIDEN_ID_COLUMNS 驱动，等价于逐列覆盖。
  for (const key of EXPECTED_WIDEN_COLUMNS) {
    const [table, column] = key.split('.');
    assert.ok(
      WIDEN_ID_COLUMNS.some((c) => c.table === table && c.column === column),
      `${key} 没有被加宽步骤列出，已装库升不上去（${key} 仍会是 VARCHAR(20)）`,
    );
  }
});

// ==================== 格 3：列宽 32 与生成器上限钉成同一件事 ====================

test('格 3：ID_MAX_LENGTH === 32，且最长前缀 + 1 分隔符 + 20 主体 ≤ 列宽 32', () => {
  assert.equal(ID_MAX_LENGTH, 32, 'lib/id.js 的 ID_MAX_LENGTH 必须是 32（与加宽后的列宽同源）');
  assert.equal(ID_BODY_LENGTH, 20, 'id 主体必须是 20 字符');

  const prefixes = Object.values(ID_PREFIXES);
  assert.ok(prefixes.length > 0, 'ID_PREFIXES 为空，最长前缀判据会空转');
  const longest = prefixes.reduce((a, b) => (b.length > a.length ? b : a), '');
  const required = longest.length + 1 + ID_BODY_LENGTH; // `<前缀>_<20 字符主体>`
  assert.ok(
    required <= ID_MAX_LENGTH,
    `最长前缀 ${JSON.stringify(longest)}（${longest.length}）+ 分隔符 + ${ID_BODY_LENGTH} = ${required} > ID_MAX_LENGTH ${ID_MAX_LENGTH}，列宽装不下`,
  );
});
