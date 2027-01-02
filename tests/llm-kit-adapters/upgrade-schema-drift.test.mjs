/**
 * issue #1327-c：dev 库 vs 建库脚本的 schema 漂移对齐（两条新升级步骤的连库验收 + 静态护栏）。
 *
 * 覆盖工单验收判据 5 的四件事：
 *   S1 = 表不存在时两条新步骤的 check 判「已做过」（#1332 约定，同 `rebind doc_content_units…`
 *        的 `if (!await hasTable(...)) return true`；kb_paragraphs 的 embedding 列不在同理）。
 *   S2 = 旧形状 `doc_tags`（org_id + idx_org_name + idx_org，旧建库 DDL 逐字）⇒ check false ⇒
 *        migrate 收敛为 department_id + idx_dept_name(UNIQUE) + idx_dept，数据不丢，旧索引清干净；
 *        半途态（列已改名、索引还挂旧名）同样收敛（CHANGE 后索引自动跟列，按名 DROP 再按目标名建）。
 *   S3 = 旧 `kb_paragraphs.embedding VECTOR(384)` ⇒ 收敛为 vector(1536)，行不丢、注释保留；
 *        幂等：再跑一轮 runMigrationSteps ⇒ 全 Skipped、零 DDL。
 *   S4 = issue #1332 five-e 可选 4：`doc_tags` 同时存在 org_id（NOT NULL）与 department_id 的
 *        半途态 ⇒ migrate 不 CHANGE、不自动删列（org_id 仍在、数据不丢），只发一行显式
 *        console.warn（消息含两列名），索引照旧收敛（旧行为：静默 Applied 零提示）。
 *
 * 静态护栏（S0，不连库也真跑，run-tests.mjs 全量时同样生效）：把「init 建库脚本已对齐 dev 库」
 * 的六处形状钉死（mark 无内联 UNIQUE / tasks.status NOT NULL / embedding_model_id VARCHAR(50) /
 * kb_paragraphs.embedding VECTOR(1536) / user_skill_parameters.skill_id VARCHAR(64)），
 * 并把 upgrade 的 `doc_tags table create` DDL 与 migrate-kb-to-doc-platform.js 的 INSERT 列名
 * 钉到 department_id。今后任何一侧再漂回去，这里先红。
 *
 * 门控（红线，照抄 upgrade-doc-rebuild-v2.test.mjs 的手法）：连库测只有 `DB_NAME` 在演练库
 * 白名单 **且** 环境里有 `DB_PASSWORD` 且拿得到 root 凭据才真跑；否则连库用例 skip（静态格
 * S0 永远真跑）。连库测自建自删隔离库 `touwaka_verify1327s`，`touwaka_mate` 绝不作靶库。
 * 真跑时**失败不转 skip**：门控只在开头判一次，进了真跑路径后的任何失败都是失败。
 *
 * 跑法（有库）：
 *   export DB_HOST=127.0.0.1 DB_PORT=3306 DB_USER=touwaka DB_PASSWORD=... \
 *     DB_NAME=touwaka_verify1327s
 *   node --test tests/llm-kit-adapters/upgrade-schema-drift.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

// upgrade-database.js 在模块加载时就读 DB_CONFIG：静态格在无凭据环境也要 import 成功，
// 先塞占位值（与 init-database-baseline.test.mjs 同一手法；?? 不覆盖真凭据）。
process.env.DB_USER ??= 'static-no-db';
process.env.DB_PASSWORD ??= process.env.DB_PASSWORD || 'static-no-db';
process.env.DB_NAME ??= 'static-no-db';

import logger from '../../lib/logger.js';
for (const method of ['info', 'warn', 'error', 'debug']) {
  if (typeof logger[method] === 'function') logger[method] = () => {};
}

import {
  MIGRATIONS,
  hasIndex,
  hasIndexDefinition,
  normalizeColumnType,
  runMigrationSteps,
} from '../../scripts/upgrade-database.js';
import { assertTestDatabase } from '../helpers/test-db-guard.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(`${REPO_ROOT}/${rel}`, 'utf-8');

const INIT_SOURCE = read('scripts/init-database.js');
const MIGRATE_KB_SOURCE = read('scripts/migrate-kb-to-doc-platform.js');

// ==================== 步骤定位（缺名即红，连库与静态都靠它） ====================

function findStep(name) {
  const step = MIGRATIONS.find((m) => m.name === name);
  assert.ok(step, `缺少迁移步骤：${name}`);
  return step;
}

const STEP_DOC_TAGS_RENAME = findStep('doc_tags.org_id rename to department_id (#1327-c)');
const STEP_EMBEDDING_WIDEN = findStep('kb_paragraphs.embedding widen to vector(1536) (#1327-c)');
const STEP_DOC_TAGS_CREATE = findStep('doc_tags table create');

// ==================== 门控 ====================

const DB_NAME = process.env.DB_NAME || '';
// 连库测会真的 DROP/CREATE DATABASE 并在隔离库上造旧形状表，白名单只放本单专属演练库。
// touwaka_verify1327 / 1327b / 1327c 是合法的目标库名，本文件只写自建的 1327s。
const DRILL_DATABASES = ['touwaka_verify1327', 'touwaka_verify1327b', 'touwaka_verify1327c', 'touwaka_verify1327s'];
const ISOLATED_DB = 'touwaka_verify1327s';

const DB_HOST = process.env.DB_HOST || '127.0.0.1';
const DB_PORT = Number(process.env.DB_PORT || 3306);
const DB_USER = process.env.DB_USER || 'touwaka';
const HAS_REAL_DB_PASSWORD = process.env.DB_PASSWORD && process.env.DB_PASSWORD !== 'static-no-db';

const ROOT_USER = process.env.DB_ROOT_USER || 'root';
const ROOT_PASSWORD = (process.env.DB_ROOT_PASSWORD
  || (() => {
    try {
      return readFileSync('/home/eric/.config/mcp/creds/mariadb.root-password', 'utf8').trim();
    } catch {
      return '';
    }
  })());

const SKIP = !(DRILL_DATABASES.includes(DB_NAME) && HAS_REAL_DB_PASSWORD)
  ? `连库测需要 DB_NAME ∈ ${DRILL_DATABASES.join('/')} 且 DB_PASSWORD 存在（当前 DB_NAME=${DB_NAME || '未设置'}，DB_PASSWORD=${HAS_REAL_DB_PASSWORD ? '有' : '无'}）`
  : (!ROOT_PASSWORD
    ? '缺少 root 凭据（/home/eric/.config/mcp/creds/mariadb.root-password 或 DB_ROOT_PASSWORD），建不出隔离库'
    : false);

// ==================== 旧形状 fixture（旧建库 DDL 的字面量拷贝，不许改为调用 create 步骤） ====================

// = 修前 scripts/upgrade-database.js `doc_tags table create` 的 CREATE 原文（org_id 形状）。
const DDL_LEGACY_DOC_TAGS = `
  CREATE TABLE doc_tags (
    id VARCHAR(32) NOT NULL COMMENT '标签ID',
    org_id VARCHAR(32) NOT NULL COMMENT '组织ID',
    name VARCHAR(100) NOT NULL COMMENT '标签名称',
    description TEXT NULL COMMENT '标签描述',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE INDEX idx_org_name (org_id, name),
    INDEX idx_org (org_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='标签主表'
`;

// = 修前 scripts/init-database.js kb_paragraphs 的 embedding 列形状（VECTOR(384) + 原注释），
//   表体按最小依赖造（步骤只碰 embedding 列，不依赖外键）。
const DDL_LEGACY_KB_PARAGRAPHS = `
  CREATE TABLE kb_paragraphs (
    id VARCHAR(32) PRIMARY KEY,
    section_id VARCHAR(32) NOT NULL,
    content TEXT NOT NULL,
    embedding VECTOR(384) COMMENT '向量（只有知识点才向量化）'
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='段落表（旧形状）'
`;

// ==================== 通用 helper ====================

function quoteIdent(name) {
  assert.ok(/^[A-Za-z0-9_]+$/.test(name), `非法标识符：${name}`);
  return `\`${name}\``;
}

async function openRoot() {
  return mysql.createConnection({ host: DB_HOST, port: DB_PORT, user: ROOT_USER, password: ROOT_PASSWORD });
}

async function openDrillDb(database) {
  assertTestDatabase(database, { allowedDatabases: DRILL_DATABASES });
  return mysql.createConnection({
    host: DB_HOST, port: DB_PORT, user: DB_USER, password: process.env.DB_PASSWORD, database,
  });
}

async function recreateIsolatedDb(rootConn, database) {
  assertTestDatabase(database, { allowedDatabases: DRILL_DATABASES });
  await rootConn.execute(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`);
  await rootConn.execute(
    `CREATE DATABASE ${quoteIdent(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  await rootConn.query(`CREATE USER IF NOT EXISTS ?@'%' IDENTIFIED BY ?`, [DB_USER, process.env.DB_PASSWORD]);
  await rootConn.query(`GRANT ALL PRIVILEGES ON ${quoteIdent(database)}.* TO ?@'%'`, [DB_USER]);
  await rootConn.execute('FLUSH PRIVILEGES');
}

async function dropIsolatedDb(rootConn, database) {
  try {
    assertTestDatabase(database, { allowedDatabases: DRILL_DATABASES });
    await rootConn.execute(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`);
  } catch {
    /* 清理尽力而为：靶库名已过白名单硬断言，drop 失败不改变测试结论 */
  }
}

/** 把连接包一层代理，记录 execute/query 发过的全部 SQL（幂等判据：真跑轮不许再有 DDL）。 */
function guardConnection(conn, sqlLog) {
  return new Proxy(conn, {
    get(target, prop) {
      if (prop === 'execute' || prop === 'query') {
        return async (sql, ...rest) => {
          sqlLog.push(typeof sql === 'string' ? sql : String(sql?.sql ?? sql));
          return target[prop](sql, ...rest);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function isDdl(sql) {
  return /^\s*(ALTER|CREATE|DROP)\b/i.test(String(sql).replace(/\s+/g, ' ').trim());
}

/** 从源码里截出某张表的 CREATE TABLE 块（括号配平），把静态断言钉到目标表自身体内。 */
function createBlockOf(source, table) {
  const re = new RegExp(`CREATE TABLE\\s+(?:IF NOT EXISTS\\s+)?\`?${table}\`?\\s*\\(`, 'i');
  const start = source.search(re);
  assert.ok(start >= 0, `源码里找不到 ${table} 的 CREATE TABLE`);
  const open = source.indexOf('(', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '(') depth += 1;
    else if (source[i] === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`${table} 的 CREATE TABLE 括号不闭合`);
}

async function columnInfo(conn, table, column) {
  const [rows] = await conn.execute(
    `SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_COMMENT FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column],
  );
  return rows[0] ?? null;
}

async function localHasColumn(conn, table, column) {
  return (await columnInfo(conn, table, column)) !== null;
}

// ==================== S0 静态护栏（无库也真跑） ====================

test('S0 静态：init 建库脚本的 6 处漂移形状已对齐 dev 库，upgrade/migrate 侧同步', () => {
  // ① skills.mark：内联 UNIQUE 已去掉（唯一约束由 upgrade 步骤的 idx_mark 负责，
  //    内联 UNIQUE 会多造一把名为 mark 的索引，与 dev 库漂移）。断言只钉 skills 表自身体内
  //    （roles 表也有 mark VARCHAR(50) UNIQUE，那是它自己的合法约束，不受本单管）。
  const skillsBlock = createBlockOf(INIT_SOURCE, 'skills');
  assert.doesNotMatch(
    skillsBlock,
    /mark VARCHAR\(50\) UNIQUE/,
    'init 的 skills.mark 不许恢复内联 UNIQUE（dev 库只有 idx_mark，内联 UNIQUE 会多造 mark 索引）',
  );
  assert.match(skillsBlock, /mark VARCHAR\(50\) COMMENT '技能标识/, 'init 的 skills.mark 列本体必须还在');

  // ② tasks.status：NOT NULL DEFAULT 'active'（dev 库实测 NOT NULL）。
  assert.match(
    INIT_SOURCE,
    /status ENUM\('active', 'autonomous_wait', 'autonomous_working', 'error', 'archived', 'deleted'\) NOT NULL DEFAULT 'active'/,
    'init 的 tasks.status 必须 NOT NULL DEFAULT \'active\'（对齐 dev 库）',
  );

  // ③ knowledge_bases.embedding_model_id：VARCHAR(50)（与 upgrade 加列步骤/dev 库一致）。
  assert.match(
    INIT_SOURCE,
    /embedding_model_id VARCHAR\(50\) COMMENT '关联 ai_models 表'/,
    'init 的 knowledge_bases.embedding_model_id 必须 VARCHAR(50)',
  );

  // ④ kb_paragraphs.embedding：VECTOR(1536)（models/kb_paragraph.js 与 lib/vector-utils.js
  //    的 DB_VECTOR_DIM=1536 都按 1536 走）。
  assert.match(
    INIT_SOURCE,
    /embedding VECTOR\(1536\) COMMENT '向量（只有知识点才向量化）'/,
    'init 的 kb_paragraphs.embedding 必须 VECTOR(1536)（DB_VECTOR_DIM=1536）',
  );

  // ⑤ user_skill_parameters.skill_id：VARCHAR(64)（dev 库实测 varchar(64)）。
  assert.match(
    INIT_SOURCE,
    /skill_id VARCHAR\(64\) NOT NULL COMMENT '技能ID'/,
    'init 的 user_skill_parameters.skill_id 必须 VARCHAR(64)',
  );

  // ⑥ upgrade 的 doc_tags 建表 DDL：department_id + idx_dept_*，不再有 org_id 列。
  const createBody = STEP_DOC_TAGS_CREATE.migrate.toString();
  assert.match(createBody, /department_id VARCHAR\(32\) NOT NULL COMMENT '部门ID'/,
    'upgrade 的 doc_tags 建表必须建 department_id（对齐 dev 库/模型）');
  assert.match(createBody, /UNIQUE INDEX idx_dept_name \(department_id, name\)/, '必须建 idx_dept_name');
  assert.match(createBody, /INDEX idx_dept \(department_id\)/, '必须建 idx_dept');
  assert.doesNotMatch(createBody, /org_id/, 'doc_tags 建表 DDL 不许再出现 org_id');

  // ⑦ 迁移脚本 doc_tags INSERT：列名已改 department_id。
  const tagInsert = MIGRATE_KB_SOURCE.match(/INSERT INTO doc_tags \(([\s\S]*?)\)/);
  assert.ok(tagInsert, 'migrate-kb-to-doc-platform.js 里找不到 doc_tags 的 INSERT');
  assert.match(tagInsert[1], /department_id/, 'doc_tags INSERT 必须写 department_id');
  assert.doesNotMatch(tagInsert[1], /org_id/, 'doc_tags INSERT 不许再写 org_id');

  // ⑧ 两条新步骤必须在 MIGRATIONS 里且排在 `doc_tags table create` 之后（改名步骤在被依赖步骤之前收敛）。
  const names = MIGRATIONS.map((m) => m.name);
  const createIdx = names.indexOf('doc_tags table create');
  assert.ok(createIdx >= 0, '缺少 doc_tags table create');
  assert.ok(
    names.indexOf(STEP_DOC_TAGS_RENAME.name) > createIdx,
    'doc_tags 改名对齐步骤必须排在 doc_tags table create 之后',
  );
});

// ==================== 连库测 ====================

async function withIsolatedDb(run) {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, ISOLATED_DB);
    conn = await openDrillDb(ISOLATED_DB);
    await run(conn);
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, ISOLATED_DB);
    await root.end().catch(() => {});
  }
}

test('S1 表不存在：两条新步骤 check 判「已做过」（migrate 无活可干不抛）', { skip: SKIP }, async () => {
  await withIsolatedDb(async (conn) => {
    // 空库（一张表都没有）：#1332 约定 ⇒ check true，绝不永久 pending。
    assert.equal(await STEP_DOC_TAGS_RENAME.check(conn), true,
      'doc_tags 表不在时 check 必须判已做过（同 rebind doc_content_units 的约定）');
    assert.equal(await STEP_EMBEDDING_WIDEN.check(conn), true,
      'kb_paragraphs 表不在时 check 必须判已做过');

    // #1332 five-e 可选 3：绕过 check **直接调 migrate** 也必须不炸（修前 embedding 步骤
    // 无脑发 ALTER ⇒ Table doesn't exist；doc_tags 步骤同形态对称）。
    const log0 = [];
    await STEP_DOC_TAGS_RENAME.migrate(guardConnection(conn, log0));
    await STEP_EMBEDDING_WIDEN.migrate(guardConnection(conn, log0));
    assert.deepEqual(log0.filter(isDdl), [], '空库上直接调 migrate 必须零 DDL（⏭️ 跳过而非炸）');

    // 半途态：表在但列缺失 ⇒ embedding 步骤同样判已做过（没有可改的列）。
    await conn.execute(`CREATE TABLE kb_paragraphs (
      id VARCHAR(32) PRIMARY KEY,
      content TEXT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    assert.equal(await STEP_EMBEDDING_WIDEN.check(conn), true,
      'kb_paragraphs 存在但没有 embedding 列时 check 必须判已做过');
    // 同上：列不在的直接调 migrate 也必须 ⏭️ 跳过而非 Unknown column/炸。
    const log1 = [];
    await STEP_EMBEDDING_WIDEN.migrate(guardConnection(conn, log1));
    assert.deepEqual(log1.filter(isDdl), [], 'embedding 列不在时直接调 migrate 必须零 DDL');
    // 真跑一轮：两步都必须 Skipped 且零 DDL（check true ⇒ runMigrationSteps 不会进 migrate）。
    const log = [];
    const results = await runMigrationSteps(guardConnection(conn, log), {
      migrations: [STEP_DOC_TAGS_RENAME, STEP_EMBEDDING_WIDEN],
    });
    assert.deepEqual(results.applied, [], '表/列不存在时不许应用任何步骤');
    assert.deepEqual(results.failed, [], '表/列不存在时不许失败');
    assert.deepEqual(results.skipped.sort(), [STEP_DOC_TAGS_RENAME.name, STEP_EMBEDDING_WIDEN.name].sort());
    assert.deepEqual(log.filter(isDdl), [], '无活可干时不许发 DDL');
  });
});

test('S2 旧形状 doc_tags（org_id + idx_org_name + idx_org）⇒ 收敛为 department_id + idx_dept_*，数据不丢、幂等', { skip: SKIP }, async () => {
  await withIsolatedDb(async (conn) => {
    await conn.execute(DDL_LEGACY_DOC_TAGS);
    await conn.execute(
      `INSERT INTO doc_tags (id, org_id, name) VALUES ('t_fix_1', 'dept_a', '合同类'), ('t_fix_2', 'dept_b', '招聘类')`,
    );

    assert.equal(await STEP_DOC_TAGS_RENAME.check(conn), false, '旧形状上 check 必须 false');
    assert.equal(await localHasColumn(conn, 'doc_tags', 'org_id'), true);

    const log = [];
    await STEP_DOC_TAGS_RENAME.migrate(guardConnection(conn, log));
    assert.equal(await STEP_DOC_TAGS_RENAME.check(conn), true, 'migrate 后 check 必须收敛为 true');
    assert.ok(log.some((s) => /CHANGE COLUMN org_id department_id/.test(String(s))),
      'migrate 必须真的发 CHANGE COLUMN org_id → department_id');

    // 列与数据：数据随列改名保留，形状与 dev 库/模型一致。
    const col = await columnInfo(conn, 'doc_tags', 'department_id');
    assert.ok(col, 'department_id 列必须存在');
    assert.equal(normalizeColumnType(col.COLUMN_TYPE), 'varchar(32)');
    assert.equal(col.IS_NULLABLE, 'NO');
    assert.equal(col.COLUMN_COMMENT, '部门ID');
    assert.equal(await localHasColumn(conn, 'doc_tags', 'org_id'), false, 'org_id 必须不再存在');
    const [rows] = await conn.execute(`SELECT id, department_id FROM doc_tags ORDER BY id`);
    assert.deepEqual(rows, [
      { id: 't_fix_1', department_id: 'dept_a' },
      { id: 't_fix_2', department_id: 'dept_b' },
    ], '改名必须保数据');

    // 索引：旧名拆净、新索引按定义就位（唯一性 + 列序）。
    assert.equal(await hasIndex(conn, 'doc_tags', 'idx_org_name'), false, 'idx_org_name 必须已拆');
    assert.equal(await hasIndex(conn, 'doc_tags', 'idx_org'), false, 'idx_org 必须已拆');
    assert.equal(await hasIndexDefinition(conn, 'doc_tags', 'idx_dept_name', { unique: true, columns: ['department_id', 'name'] }), true);
    assert.equal(await hasIndexDefinition(conn, 'doc_tags', 'idx_dept', { unique: false, columns: ['department_id'] }), true);

    // 幂等：再跑一轮 runMigrationSteps ⇒ 全 Skipped、零 DDL。
    const log2 = [];
    const results = await runMigrationSteps(guardConnection(conn, log2), { migrations: [STEP_DOC_TAGS_RENAME] });
    assert.deepEqual(results.applied, [], '已收敛库上不许再应用');
    assert.deepEqual(results.skipped, [STEP_DOC_TAGS_RENAME.name]);
    assert.deepEqual(log2.filter(isDdl), [], '已收敛库上不许再发 DDL');

    // 半途态回归：列已改名、索引还挂着旧名（CHANGE 后索引自动跟列但名字不对）⇒ 必须收敛。
    await conn.execute(`ALTER TABLE doc_tags DROP INDEX idx_dept_name, DROP INDEX idx_dept`);
    await conn.execute(`ALTER TABLE doc_tags ADD UNIQUE INDEX idx_org_name (department_id, name), ADD INDEX idx_org (department_id)`);
    assert.equal(await STEP_DOC_TAGS_RENAME.check(conn), false, '索引名/定义不对时 check 必须 false');
    await STEP_DOC_TAGS_RENAME.migrate(conn);
    assert.equal(await STEP_DOC_TAGS_RENAME.check(conn), true, '半途态 migrate 后必须收敛');
    assert.equal(await hasIndex(conn, 'doc_tags', 'idx_org_name'), false);
    assert.equal(await hasIndex(conn, 'doc_tags', 'idx_org'), false);
  });
});

test('S3 旧 kb_paragraphs.embedding VECTOR(384) ⇒ 收敛为 vector(1536)、行不丢、幂等', { skip: SKIP }, async () => {
  await withIsolatedDb(async (conn) => {
    await conn.execute(DDL_LEGACY_KB_PARAGRAPHS);
    const v384 = `[${Array(384).fill(1).join(',')}]`;
    // MariaDB 的 VECTOR 列不接受裸字符串字面量，必须走 VEC_FromText()（本机实测）。
    await conn.execute(`INSERT INTO kb_paragraphs (id, section_id, content, embedding) VALUES ('p_fix_1', 's1', '甲', VEC_FromText(?))`, [v384]);
    await conn.execute(`INSERT INTO kb_paragraphs (id, section_id, content, embedding) VALUES ('p_fix_2', 's1', '乙', NULL)`);

    assert.equal(await STEP_EMBEDDING_WIDEN.check(conn), false, 'vector(384) 上 check 必须 false');

    const log = [];
    await STEP_EMBEDDING_WIDEN.migrate(guardConnection(conn, log));
    assert.ok(log.some((s) => /MODIFY COLUMN embedding VECTOR\(1536\)/.test(String(s))),
      'migrate 必须真的发 MODIFY COLUMN embedding VECTOR(1536)');
    assert.equal(await STEP_EMBEDDING_WIDEN.check(conn), true, 'migrate 后 check 必须收敛为 true');

    const col = await columnInfo(conn, 'kb_paragraphs', 'embedding');
    assert.equal(normalizeColumnType(col.COLUMN_TYPE), 'vector(1536)', '列型必须是 vector(1536)');
    assert.equal(col.COLUMN_COMMENT, '向量（只有知识点才向量化）', '列注释必须保留');

    const [countRows] = await conn.execute(`SELECT COUNT(*) AS n FROM kb_paragraphs`);
    assert.equal(Number(countRows[0].n), 2, '改列不许丢行（旧 384 维值失效是预期，行必须在）');

    // 幂等：再跑一轮 ⇒ Skipped、零 DDL。
    const log2 = [];
    const results = await runMigrationSteps(guardConnection(conn, log2), { migrations: [STEP_EMBEDDING_WIDEN] });
    assert.deepEqual(results.applied, []);
    assert.deepEqual(results.skipped, [STEP_EMBEDDING_WIDEN.name]);
    assert.deepEqual(log2.filter(isDdl), [], '已收敛库上不许再发 DDL');
  });
});

test('S4 doc_tags 同时存在 org_id（NOT NULL）与 department_id（半途态）：migrate 不删列不 CHANGE、发显式 console.warn、索引照旧收敛（#1332 five-e 可选 4）', { skip: SKIP }, async (t) => {
  await withIsolatedDb(async (conn) => {
    // 半途态 fixture：旧 org_id 形状（S2 同源 DDL）之上手工补出 department_id —— 两列并存，
    // 这正是旧实现「CHANGE 被跳过、check 只看 department_id+索引 ⇒ 报 Applied 却静默留 org_id」的形状。
    await conn.execute(DDL_LEGACY_DOC_TAGS);
    await conn.execute(
      `INSERT INTO doc_tags (id, org_id, name) VALUES ('t_half_1', 'dept_a', '合同类'), ('t_half_2', 'dept_b', '招聘类')`,
    );
    await conn.execute(
      `ALTER TABLE doc_tags ADD COLUMN department_id VARCHAR(32) NULL COMMENT '部门ID' AFTER org_id`,
    );
    assert.equal(await localHasColumn(conn, 'doc_tags', 'org_id'), true, '前置：org_id 在');
    assert.equal(await localHasColumn(conn, 'doc_tags', 'department_id'), true, '前置：department_id 也在（两列并存）');
    assert.equal(await STEP_DOC_TAGS_RENAME.check(conn), false, '目标索引未收敛 ⇒ check 必须 false');

    // 收集 console.warn（t.mock.method 自带跑完还原）。
    const warnMock = t.mock.method(console, 'warn');
    const log = [];
    await STEP_DOC_TAGS_RENAME.migrate(guardConnection(conn, log));

    // 1) 显式告警：恰好一条，消息同时含两个列名（旧实现这里零提示）。
    const halfWarns = warnMock.mock.calls
      .map((c) => c.arguments.map(String).join(' '))
      .filter((m) => m.includes('org_id') && m.includes('department_id'));
    assert.equal(halfWarns.length, 1, `半途态必须恰好一条含两列名的 console.warn，实际全部 warn：${JSON.stringify(warnMock.mock.calls.map((c) => c.arguments))}`);
    // 2) 不丢列、不丢数据：org_id 原样在（未自动删列），行值逐字不变。
    assert.equal(await localHasColumn(conn, 'doc_tags', 'org_id'), true, 'org_id 必须仍在（不许自动删列/丢数据）');
    assert.equal(await localHasColumn(conn, 'doc_tags', 'department_id'), true, 'department_id 也必须仍在');
    assert.ok(!log.some((s) => /DROP\s+COLUMN/i.test(String(s))), `半途态收敛不得发 DROP COLUMN，实际：${log.join(' | ')}`);
    assert.ok(!log.some((s) => /CHANGE COLUMN org_id/i.test(String(s))), '两列并存时 CHANGE 必须被跳过（否则会撞已存在的 department_id）');
    const [rows] = await conn.execute(`SELECT id, org_id, department_id, name FROM doc_tags ORDER BY id`);
    assert.deepEqual(rows, [
      { id: 't_half_1', org_id: 'dept_a', department_id: null, name: '合同类' },
      { id: 't_half_2', org_id: 'dept_b', department_id: null, name: '招聘类' },
    ], 'org_id 列值必须原样保留（告警不伴任何数据动作）');

    // 3) 索引照旧收敛（告警不阻断原有职责）。
    assert.equal(await STEP_DOC_TAGS_RENAME.check(conn), true, '告警后索引必须照旧收敛，check 转 true');
    assert.equal(await hasIndex(conn, 'doc_tags', 'idx_org_name'), false, 'idx_org_name 必须已拆');
    assert.equal(await hasIndex(conn, 'doc_tags', 'idx_org'), false, 'idx_org 必须已拆');
    assert.equal(await hasIndexDefinition(conn, 'doc_tags', 'idx_dept_name', { unique: true, columns: ['department_id', 'name'] }), true);
    assert.equal(await hasIndexDefinition(conn, 'doc_tags', 'idx_dept', { unique: false, columns: ['department_id'] }), true);

    // 4) 收敛后 check true ⇒ runMigrationSteps 判 Skipped（半途态不会造永久 pending）。
    const log2 = [];
    const results = await runMigrationSteps(guardConnection(conn, log2), { migrations: [STEP_DOC_TAGS_RENAME] });
    assert.deepEqual(results.applied, []);
    assert.deepEqual(results.skipped, [STEP_DOC_TAGS_RENAME.name]);
    assert.deepEqual(log2.filter(isDdl), [], '已收敛库上不许再发 DDL');
  });
});
