/**
 * issue #1332-bg：B 组 5 步的「最终对象状态」check + 两个机制闸（safeExecute 默认不吞 FK 错误、
 * migrate 后重跑 check）。
 *
 * 无库也能跑（桩测真跑）；连库测在 DB_NAME + DB_PASSWORD 齐备时真跑（演练库 touwaka_verify1332），
 * 否则 skip。`node --test tests/llm-kit-adapters/upgrade-b-group.test.mjs` 在无库时必须 exit 0。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import {
  MIGRATIONS,
  runMigrationSteps,
  summarizeUpgradeOutcome,
  safeExecute,
  STANDARD_ANCHOR_TOOL_NAMES,
} from '../../scripts/upgrade-database.js';
import { assertTestDatabase } from '../helpers/test-db-guard.mjs';

const DB_NAME = process.env.DB_NAME || '';
// 连库测会对靶库做 DROP INDEX / DROP COLUMN / DROP FOREIGN KEY / DELETE，所以只允许打在
// 本单新建的演练库上。全量门禁（scripts/run-tests.mjs）默认用 DB_NAME=touwaka_mate 跑，
// 不卡白名单就会把只读的 mate 改成半途态；llm_kit_test 同理（那不是本单的靶库）。
const DRILL_DATABASES = ['touwaka_verify1332', 'touwaka_verify1332b', 'touwaka_verify1332c'];
const DB_ENABLED = DRILL_DATABASES.includes(DB_NAME) && Boolean(process.env.DB_PASSWORD);
const SKIP_DB = DB_ENABLED
  ? false
  : `连库测只打在演练库 ${DRILL_DATABASES.join('/')} 上（当前 DB_NAME=${DB_NAME || '未设置'}）`;

function findStep(name) {
  const step = MIGRATIONS.find((m) => m.name === name);
  assert.ok(step, `缺少迁移步骤：${name}`);
  return step;
}

const STEP_A1 = findStep('skills.mark column add');
const STEP_A2 = findStep('knowledge_bases.visibility and creator_id columns add');
const STEP_A3 = findStep('mcp_servers.add_transport_type_and_http_fields');
const STEP_A4 = findStep('mini_app_rows.status_unified_migration');
const STEP_A5 = findStep('fix standard-anchor tool params (R4-2)');
const STEP_REBUILD_V2 = findStep('doc platform core tables rebuild v2');

// #1332-bg-b 必修 2：桩里「同名索引存在」时的默认定义 = 该步骤期望的正确定义；
// 要造同名错定义用 state.indexDefs[table][indexName] 覆盖。
const EXPECTED_INDEX_DEFS = {
  idx_mark: { unique: true, columns: ['mark'] },
  idx_kb_visibility: { unique: false, columns: ['visibility'] },
  idx_kb_creator: { unique: false, columns: ['creator_id'] },
  idx_app_status: { unique: false, columns: ['app_id', 'status'] },
};

const anchorToolParameters = (withTarget) => JSON.stringify(
  withTarget
    ? { type: 'object', properties: { standard_id: { type: 'string' }, target_outline_id: { type: 'string' } } }
    : { type: 'object', properties: { standard_id: { type: 'string' } } }
);

/**
 * 假 connection：只认这几步真正会发的 SQL，收到未预期 SQL 直接抛（照抄
 * tests/llm-kit-adapters/upgrade-final-object-state.test.mjs 的 makeStubConnection 手法）。
 */
function makeStubConnection(state = {}) {
  const calls = [];
  const rowsOf = (rows) => [rows];
  return {
    calls,
    async execute(sql, params = []) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({ sql: text, params });

      // hasTable
      if (/SELECT TABLE_NAME FROM INFORMATION_SCHEMA\.TABLES/.test(text)) {
        return rowsOf((state.tables ?? []).includes(params[1]) ? [{ TABLE_NAME: params[1] }] : []);
      }
      // A4 check 自带的 status 列查询（单参数版，必须先于通用 hasColumn 匹配）
      if (/COLUMN_NAME = 'status'/.test(text) && /TABLE_NAME = 'mini_app_rows'/.test(text)) {
        const cols = state.columns?.mini_app_rows ?? [];
        return rowsOf(cols.includes('status') ? [{ COLUMN_NAME: 'status' }] : []);
      }
      // hasColumn
      if (/SELECT COLUMN_NAME FROM INFORMATION_SCHEMA\.COLUMNS/.test(text)) {
        const table = params[1];
        const column = params[2];
        const cols = state.columns?.[table];
        if (!cols) return rowsOf([]);
        if (Array.isArray(cols) && cols.includes(column)) return rowsOf([{ COLUMN_NAME: column }]);
        if (typeof cols === 'string' && cols === column) return rowsOf([{ COLUMN_NAME: column }]);
        return rowsOf([]);
      }
      // hasIndex
      if (/SELECT INDEX_NAME FROM INFORMATION_SCHEMA\.STATISTICS/.test(text)) {
        const idx = state.indexes?.[params[1]];
        return rowsOf(Array.isArray(idx) && idx.includes(params[2]) ? [{ INDEX_NAME: params[2] }] : []);
      }
      // hasIndexDefinition（#1332-bg-b 必修 2：NON_UNIQUE + 按 SEQ_IN_INDEX 排序的列）
      if (/SELECT NON_UNIQUE, COLUMN_NAME FROM INFORMATION_SCHEMA\.STATISTICS/.test(text)) {
        const table = params[1];
        const indexName = params[2];
        const names = state.indexes?.[table];
        if (!Array.isArray(names) || !names.includes(indexName)) return rowsOf([]);
        const def = state.indexDefs?.[table]?.[indexName] ?? EXPECTED_INDEX_DEFS[indexName];
        if (!def) return rowsOf([{ NON_UNIQUE: 1, COLUMN_NAME: '__stub_no_def__', SEQ_IN_INDEX: 1 }]);
        return rowsOf(def.columns.map((column, i) => ({
          NON_UNIQUE: def.unique ? 0 : 1,
          COLUMN_NAME: column,
          SEQ_IN_INDEX: i + 1,
        })));
      }
      // fkRelationshipPresent
      if (/FROM INFORMATION_SCHEMA\.KEY_COLUMN_USAGE/.test(text)) {
        return rowsOf(state.fkPresent ? [{ 1: 1 }] : []);
      }
      // countOrphanRows
      if (/AS orphan_count/.test(text)) {
        return rowsOf([{ orphan_count: state.orphans ?? 0 }]);
      }
      // A1 回填核查
      if (/SELECT COUNT\(\*\) AS pending_count FROM skills WHERE mark IS NULL/.test(text)) {
        return rowsOf([{ pending_count: state.markNullCount ?? 0 }]);
      }
      // A2 回填核查
      if (/SELECT COUNT\(\*\) AS pending_count FROM knowledge_bases WHERE creator_id = ''/.test(text)) {
        return rowsOf([{ pending_count: state.creatorEmptyCount ?? 0 }]);
      }
      // A3 回填核查
      if (/SELECT COUNT\(\*\) AS pending_count FROM mcp_servers WHERE transport_type IS NULL/.test(text)) {
        return rowsOf([{ pending_count: state.transportNullCount ?? 0 }]);
      }
      // hasForeignKey（本单未用到，留着以免 stub 误抛）
      if (/SELECT 1 FROM INFORMATION_SCHEMA\.TABLE_CONSTRAINTS/.test(text)) {
        return rowsOf(state.constraintByName ? [{ CONSTRAINT_NAME: params[2] }] : []);
      }
      // A5 check
      if (/SELECT id FROM skills WHERE name = 'standard-anchor'/.test(text)) {
        return rowsOf(state.anchorSkillId ? [{ id: state.anchorSkillId }] : []);
      }
      if (/SELECT name, parameters FROM skill_tools WHERE skill_id = \?/.test(text)) {
        return rowsOf(state.anchorTools ?? []);
      }
      throw new Error(`未预期的 SQL: ${text.slice(0, 120)}`);
    },
  };
}

/** A 组各步「齐备态」的桩状态：check 必须 true。 */
function a1Complete(over = {}) {
  return {
    columns: { skills: ['mark'] },
    indexes: { skills: ['idx_mark'] },
    markNullCount: 0,
    ...over,
  };
}

function a2Complete(over = {}) {
  return {
    columns: { knowledge_bases: ['visibility', 'creator_id', 'owner_id'], users: ['id'] },
    indexes: { knowledge_bases: ['idx_kb_visibility', 'idx_kb_creator'] },
    tables: ['knowledge_bases', 'users'],
    fkPresent: true,
    orphans: 0,
    creatorEmptyCount: 0,
    ...over,
  };
}

function a3Complete(over = {}) {
  return {
    columns: { mcp_servers: ['transport_type', 'url', 'headers'] },
    transportNullCount: 0,
    ...over,
  };
}

function a4Complete(over = {}) {
  const cols = ['status', 'app_id'];
  return { columns: { mini_app_rows: over.hasUnderscoreStatus ? [...cols, '_status'] : cols }, indexes: { mini_app_rows: ['idx_app_status'] }, ...over };
}

function a5Complete(over = {}) {
  return {
    anchorSkillId: 'skill-standard-anchor',
    anchorTools: STANDARD_ANCHOR_TOOL_NAMES.map((name) => ({
      name,
      parameters: anchorToolParameters(name === 'write_anchor_result'),
    })),
    ...over,
  };
}

// ==================== A1 skills.mark ====================

test('A1 skills.mark check：列 + 唯一索引 + 无 NULL 行 三者齐备才 true', async () => {
  assert.equal(await STEP_A1.check(makeStubConnection(a1Complete())), true);
  // 缺列
  assert.equal(await STEP_A1.check(makeStubConnection(a1Complete({ columns: { skills: [] } }))), false);
  // 列在、唯一索引不在（半途态）
  assert.equal(await STEP_A1.check(makeStubConnection(a1Complete({ indexes: { skills: [] } }))), false);
  // 列 + 索引在、回填没做完
  assert.equal(await STEP_A1.check(makeStubConnection(a1Complete({ markNullCount: 2 }))), false);
  // #1332-bg-b 必修 2：同名但非唯一的 idx_mark ⇒ 唯一约束并未落实，必须判 pending
  assert.equal(await STEP_A1.check(makeStubConnection(a1Complete({
    indexDefs: { skills: { idx_mark: { unique: false, columns: ['mark'] } } },
  }))), false);
  // 同名且唯一但列不对（不是 mark）⇒ 同样判 pending
  assert.equal(await STEP_A1.check(makeStubConnection(a1Complete({
    indexDefs: { skills: { idx_mark: { unique: true, columns: ['name'] } } },
  }))), false);
  // 同名同列但多挂了一列（复合索引冒充）⇒ 列数不等也是错定义
  assert.equal(await STEP_A1.check(makeStubConnection(a1Complete({
    indexDefs: { skills: { idx_mark: { unique: true, columns: ['mark', 'name'] } } },
  }))), false);
});

// ==================== A2 knowledge_bases ====================

test('A2 knowledge_bases check：两列 + 两索引 + FK + 回填 齐备才 true', async () => {
  assert.equal(await STEP_A2.check(makeStubConnection(a2Complete())), true);
  // 缺 creator_id 列
  assert.equal(await STEP_A2.check(makeStubConnection(a2Complete({ columns: { knowledge_bases: ['visibility', 'owner_id'], users: ['id'] } }))), false);
  // 缺 visibility 列
  assert.equal(await STEP_A2.check(makeStubConnection(a2Complete({ columns: { knowledge_bases: ['creator_id', 'owner_id'], users: ['id'] } }))), false);
  // 缺 idx_kb_visibility
  assert.equal(await STEP_A2.check(makeStubConnection(a2Complete({ indexes: { knowledge_bases: ['idx_kb_creator'] } }))), false);
  // 缺 idx_kb_creator
  assert.equal(await STEP_A2.check(makeStubConnection(a2Complete({ indexes: { knowledge_bases: ['idx_kb_visibility'] } }))), false);
  // 回填没做完
  assert.equal(await STEP_A2.check(makeStubConnection(a2Complete({ creatorEmptyCount: 3 }))), false);
  // FK 关系不在且数据可满足 ⇒ 待做
  assert.equal(await STEP_A2.check(makeStubConnection(a2Complete({ fkPresent: false, orphans: 0 }))), false);
  // #1332-bg-b 必修 2：同名索引但列不对（idx_kb_visibility 挂在 owner_id 上）⇒ 待做
  assert.equal(await STEP_A2.check(makeStubConnection(a2Complete({
    indexDefs: { knowledge_bases: { idx_kb_visibility: { unique: false, columns: ['owner_id'] } } },
  }))), false);
  // 同名同列但被建成唯一索引 ⇒ 非唯一定义不符，同样待做
  assert.equal(await STEP_A2.check(makeStubConnection(a2Complete({
    indexDefs: { knowledge_bases: { idx_kb_creator: { unique: true, columns: ['creator_id'] } } },
  }))), false);
});

test('A2 knowledge_bases check：FK 前提不满足（孤立行 / 目标表列缺失）⇒ 判已做过，不造永久 pending', async () => {
  // 有孤立行 ⇒ 数据不可满足 ⇒ 已做过
  assert.equal(await STEP_A2.check(makeStubConnection(a2Complete({ fkPresent: false, orphans: 4 }))), true);
  // 父表 users 不在 ⇒ 前提缺失 ⇒ 已做过
  assert.equal(await STEP_A2.check(makeStubConnection(a2Complete({ fkPresent: false, tables: ['knowledge_bases'] }))), true);
});

// ==================== A3 mcp_servers ====================

test('A3 mcp_servers check：三列 + 无 NULL transport_type 才 true', async () => {
  assert.equal(await STEP_A3.check(makeStubConnection(a3Complete())), true);
  assert.equal(await STEP_A3.check(makeStubConnection(a3Complete({ columns: { mcp_servers: ['transport_type'] } }))), false);
  assert.equal(await STEP_A3.check(makeStubConnection(a3Complete({ columns: { mcp_servers: ['transport_type', 'url'] } }))), false);
  assert.equal(await STEP_A3.check(makeStubConnection(a3Complete({ columns: { mcp_servers: ['url', 'headers'] } }))), false);
  assert.equal(await STEP_A3.check(makeStubConnection(a3Complete({ transportNullCount: 1 }))), false);
});

// ==================== A4 mini_app_rows ====================

test('A4 mini_app_rows check：status 在 + _status 不在 + idx_app_status 在 才 true', async () => {
  assert.equal(await STEP_A4.check(makeStubConnection(a4Complete())), true);
  // status 不在 ⇒ 待做
  assert.equal(await STEP_A4.check(makeStubConnection(a4Complete({ columns: { mini_app_rows: ['app_id'] } }))), false);
  // status 在但 _status 还挂着 ⇒ DROP 没核实 ⇒ 待做
  assert.equal(await STEP_A4.check(makeStubConnection(a4Complete({ hasUnderscoreStatus: true }))), false);
  // status 在、_status 不在，但索引没加 ⇒ 待做
  assert.equal(await STEP_A4.check(makeStubConnection(a4Complete({ indexes: { mini_app_rows: [] } }))), false);
  // #1332-bg-b 必修 2：同名 idx_app_status 只挂在单列 app_id 上 ⇒ 列不对，必须判 pending
  assert.equal(await STEP_A4.check(makeStubConnection(a4Complete({
    indexDefs: { mini_app_rows: { idx_app_status: { unique: false, columns: ['app_id'] } } },
  }))), false);
  // 同名同列但被建成唯一索引 ⇒ 非唯一定义不符，同样待做
  assert.equal(await STEP_A4.check(makeStubConnection(a4Complete({
    indexDefs: { mini_app_rows: { idx_app_status: { unique: true, columns: ['app_id', 'status'] } } },
  }))), false);
});

// ==================== A5 standard-anchor ====================

test('A5 standard-anchor check：无该技能判已做过；有技能则 12 行齐全且含 target_outline_id 才 true', async () => {
  assert.equal(await STEP_A5.check(makeStubConnection(a5Complete())), true);
  // 无该技能 ⇒ 无活可干
  assert.equal(await STEP_A5.check(makeStubConnection(a5Complete({ anchorSkillId: null }))), true);
  // 半途崩后的 0 行态（旧 check 在这里判「已做过」）
  assert.equal(await STEP_A5.check(makeStubConnection(a5Complete({ anchorTools: [] }))), false);
  // 12 行缺 1 行
  assert.equal(await STEP_A5.check(makeStubConnection(a5Complete({
    anchorTools: STANDARD_ANCHOR_TOOL_NAMES.filter((n) => n !== 'list_reference_gaps').map((n) => ({
      name: n,
      parameters: anchorToolParameters(n === 'write_anchor_result'),
    })),
  }))), false);
  // 12 行齐全但 write_anchor_result 还是 R3-2 旧参数（缺 target_outline_id）
  assert.equal(await STEP_A5.check(makeStubConnection(a5Complete({
    anchorTools: STANDARD_ANCHOR_TOOL_NAMES.map((n) => ({ name: n, parameters: anchorToolParameters(false) })),
  }))), false);
  // parameters 坏 JSON ⇒ 需要修复
  assert.equal(await STEP_A5.check(makeStubConnection(a5Complete({
    anchorTools: STANDARD_ANCHOR_TOOL_NAMES.map((n) => ({
      name: n,
      parameters: n === 'write_anchor_result' ? '{不是 JSON' : anchorToolParameters(false),
    })),
  }))), false);
});

test('A5 standard-anchor migrate：DELETE + 12 INSERT 包在事务里，出错先 rollback 再抛', async () => {
  const events = [];
  const conn = {
    async beginTransaction() { events.push('begin'); },
    async commit() { events.push('commit'); },
    async rollback() { events.push('rollback'); },
    async execute(sql, params = []) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      if (/SELECT id FROM skills WHERE name = 'standard-anchor'/.test(text)) return [[{ id: 'skill-standard-anchor' }]];
      if (/^DELETE FROM skill_tools/.test(text)) { events.push('delete'); return [{ affectedRows: 12 }]; }
      if (/^INSERT INTO skill_tools/.test(text)) {
        events.push(`insert:${params[0]}`);
        if (params[0] === 'st-anchor-write') throw new Error('boom: duplicate entry');
        return [{ affectedRows: 1 }];
      }
      throw new Error(`未预期的 SQL: ${text.slice(0, 120)}`);
    },
  };

  await assert.rejects(() => STEP_A5.migrate(conn), /boom: duplicate entry/);
  assert.equal(events[0], 'begin');
  assert.ok(events.includes('delete'));
  assert.ok(events.includes('rollback'), `rollback 必须发生，实际事件：${events.join(',')}`);
  assert.ok(!events.includes('commit'), '出错路径绝不能 commit');
  assert.equal(events.filter((e) => e.startsWith('insert:')).length, 12, '前 11 条 INSERT 已发出、第 12 条报错');
  assert.ok(events.includes('insert:st-anchor-write'), '失败的就是最后一条 INSERT');
});

// ==================== ⑤ doc platform core tables rebuild v2：ADD FK best-effort ====================

/**
 * ⑤ 的 migrate 专用桩（#1332-bg-b 必修 1）：模拟「子表有孤立行」——所有
 * ALTER TABLE ... ADD CONSTRAINT ... FOREIGN KEY 都撞 errno 1452。9 处调用必须显式传
 * 含 'foreign key constraint' 的忽略表才能把整段 migrate 跑完不抛；把任一处显式忽略表
 * 删掉（变异注入），这里必须变红。
 */
function makeRebuildV2StubConnection() {
  const calls = [];
  return {
    calls,
    async execute(sql) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      calls.push(text);
      if (/^SET FOREIGN_KEY_CHECKS/.test(text)) return [[]];
      // hasTable：⑤ 里问到的表全在
      if (/SELECT TABLE_NAME FROM INFORMATION_SCHEMA\.TABLES/.test(text)) return [[{ TABLE_NAME: 'x' }]];
      // hasForeignKey：旧 FK 已被前置步骤拆掉 ⇒ 不再发 DROP FOREIGN KEY
      if (/SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA\.TABLE_CONSTRAINTS/.test(text)) return [[]];
      if (/^DROP TABLE IF EXISTS/.test(text)) return [[]];
      if (/^CREATE TABLE/.test(text)) return [[]];
      if (/ADD CONSTRAINT .*FOREIGN KEY/.test(text)) {
        const m = text.match(/ADD CONSTRAINT (\w+)/);
        throw new Error(`errno 1452: Cannot add or update a child row: a foreign key constraint fails (\`db\`, CONSTRAINT \`${m ? m[1] : 'fk'}\` FOREIGN KEY ...)`);
      }
      throw new Error(`未预期的 SQL: ${text.slice(0, 120)}`);
    },
  };
}

test('⑤ rebuild v2 migrate：9 处 ADD FK 全撞孤立行 1452 也必须被显式忽略表吞掉（best-effort 不抛）', async () => {
  const conn = makeRebuildV2StubConnection();
  const originalLog = console.log;
  console.log = () => {};
  try {
    await STEP_REBUILD_V2.migrate(conn);
  } finally {
    console.log = originalLog;
  }
  const fkAdds = conn.calls.filter((c) => /ADD CONSTRAINT .*FOREIGN KEY/.test(c));
  assert.equal(fkAdds.length, 9, `⑤ 必须发 9 条 ADD FK，实际 ${fkAdds.length} 条`);
  assert.ok(conn.calls.some((c) => /^SET FOREIGN_KEY_CHECKS = 1/.test(c)), 'finally 必须恢复 FOREIGN_KEY_CHECKS = 1');
});

// ==================== B safeExecute 默认忽略表 ====================

function makeThrowingConnection(message) {
  return {
    async execute() {
      const err = new Error(message);
      throw err;
    },
  };
}

test('B safeExecute：默认忽略表只剩 Duplicate / already exists，FK 类真错必须抛', async () => {
  await assert.rejects(
    () => safeExecute(makeThrowingConnection('Can`t create table `t`; refer to constraint fk_x: foreign key constraint fails'), 'sql'),
    /foreign key constraint fails/
  );
  await assert.rejects(
    () => safeExecute(makeThrowingConnection("errno 1553: Cannot drop index 'idx_x': needed in a foreign key constraint"), 'sql'),
    /foreign key constraint/
  );
  // 幂等噪声仍然被吞掉
  assert.equal(await safeExecute(makeThrowingConnection("Duplicate entry 'x' for key 'PRIMARY'"), 'sql'), false);
  assert.equal(await safeExecute(makeThrowingConnection("errno 1091: Can't DROP; check that column/key exists / index already exists"), 'sql'), false);
  // 调用方显式传自己的忽略表才继续忽略
  assert.equal(
    await safeExecute(makeThrowingConnection('Cannot add foreign key constraint'), 'sql', ['Duplicate', 'already exists', 'foreign key constraint']),
    false
  );
});

// ==================== C migrate 后重跑 check ====================

test('C runMigrationSteps：migrate 成功但 check 仍 false ⇒ 记 failed、不记 Applied', async () => {
  const calls = [];
  const noopStep = {
    name: '__mutation_empty_migrate_step__',
    check: async () => { calls.push('check'); return false; },
    migrate: async () => { calls.push('migrate'); },
  };

  const originalLog = console.log;
  console.log = () => {};
  let results;
  try {
    results = await runMigrationSteps(null, { migrations: [noopStep] });
  } finally {
    console.log = originalLog;
  }

  assert.deepEqual(calls, ['check', 'migrate', 'check'], `migrate 后必须重跑 check，实际调用：${calls.join(',')}`);
  assert.equal(results.applied.length, 0);
  assert.equal(results.failed.length, 1);
  assert.match(results.failed[0].error, /迁移后自检仍未通过/);
  assert.equal(summarizeUpgradeOutcome(results).ok, false);
});

test('C runMigrationSteps：migrate 把 check 从 false 变成 true ⇒ 记 Applied', async () => {
  let done = false;
  const step = {
    name: '__converging_step__',
    check: async () => done,
    migrate: async () => { done = true; },
  };
  const originalLog = console.log;
  console.log = () => {};
  let results;
  try {
    results = await runMigrationSteps(null, { migrations: [step] });
  } finally {
    console.log = originalLog;
  }
  assert.equal(results.applied.length, 1);
  assert.equal(results.failed.length, 0);
});

// ==================== 连库测（演练库）====================

async function openDb() {
  // 双保险：即使有人绕过上面的门控，建连前再硬断一次靶库在演练库白名单里。
  assertTestDatabase(DB_NAME, { allowedDatabases: DRILL_DATABASES });
  return mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: DB_NAME,
  });
}

async function scalar(conn, sql, params = []) {
  const [rows] = await conn.execute(sql, params);
  return Number(Object.values(rows[0])[0]);
}

test('连库 A1：索引被删 / 回填留 NULL ⇒ check false ⇒ 一次 migrate 收敛', { skip: SKIP_DB }, async () => {
  const conn = await openDb();
  try {
    assert.equal(await STEP_A1.check(conn), true, '演练库起点应是齐备态');
    await conn.execute('DROP INDEX idx_mark ON skills');
    await conn.execute('UPDATE skills SET mark = NULL WHERE id = ?', ['mcp-client']);
    assert.equal(await STEP_A1.check(conn), false, '索引缺失 + mark NULL 必须判 pending');
    await STEP_A1.migrate(conn);
    assert.equal(await STEP_A1.check(conn), true, 'migrate 一次后必须收敛');
    assert.equal(await scalar(conn, 'SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?', ['skills', 'idx_mark']), 1);
  } finally {
    await conn.execute('ALTER TABLE skills ADD UNIQUE INDEX IF NOT EXISTS idx_mark (mark)');
    await conn.execute("UPDATE skills SET mark = id WHERE mark IS NULL AND id IN ('mcp-client', 'agent-child-runner')");
    await conn.end();
  }
});

test('连库 A1（必修 2 判据）：同名非唯一 idx_mark ⇒ check false ⇒ migrate 后索引改唯一且 check true', { skip: SKIP_DB }, async () => {
  const conn = await openDb();
  try {
    assert.equal(await STEP_A1.check(conn), true, '演练库起点应是齐备态');
    await conn.execute('DROP INDEX idx_mark ON skills');
    await conn.execute('CREATE INDEX idx_mark ON skills(mark)');
    assert.equal(await STEP_A1.check(conn), false, '同名非唯一 idx_mark 必须判 pending（只查名字会漏）');
    await STEP_A1.migrate(conn);
    assert.equal(await STEP_A1.check(conn), true, 'migrate 一次后必须收敛');
    assert.equal(await scalar(conn, "SELECT NON_UNIQUE FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'skills' AND index_name = 'idx_mark' LIMIT 1"), 0, 'idx_mark 必须变成唯一索引（NON_UNIQUE=0）');
  } finally {
    await conn.execute('DROP INDEX IF EXISTS idx_mark ON skills');
    await conn.execute('ALTER TABLE skills ADD UNIQUE INDEX IF NOT EXISTS idx_mark (mark)');
    await conn.end();
  }
});

test('连库 A2：索引缺失 / FK 缺失 / 回填留空 ⇒ check false ⇒ migrate 一次补齐', { skip: SKIP_DB }, async () => {
  const conn = await openDb();
  try {
    assert.equal(await STEP_A2.check(conn), true, '演练库起点应是齐备态');
    // idx_kb_creator 正被 fk_kb_creator 占用，直接 DROP INDEX 会撞 errno 1553（正是本单从
    // safeExecute 默认忽略表里拿掉的那类错），所以先拆 FK 再拆索引。
    await conn.execute('ALTER TABLE knowledge_bases DROP FOREIGN KEY fk_kb_creator');
    await conn.execute('DROP INDEX idx_kb_creator ON knowledge_bases');
    assert.equal(await STEP_A2.check(conn), false, '索引 + FK 都缺必须判 pending');
    await STEP_A2.migrate(conn);
    assert.equal(await STEP_A2.check(conn), true, 'migrate 一次必须把索引与 FK 都补齐');

    await conn.execute('ALTER TABLE knowledge_bases DROP FOREIGN KEY fk_kb_creator');
    assert.equal(await STEP_A2.check(conn), false, 'FK 关系被删必须判 pending');
    await STEP_A2.migrate(conn);
    assert.equal(await STEP_A2.check(conn), true, 'FK 必须由 migrate 补回来');
    const [back] = await conn.execute(
      'SELECT CONSTRAINT_NAME FROM information_schema.table_constraints WHERE table_schema = DATABASE() AND table_name = ? AND constraint_name = ? AND constraint_type = ?',
      ['knowledge_bases', 'fk_kb_creator', 'FOREIGN KEY']
    );
    assert.equal(back.length, 1);
    const [idxBack] = await conn.execute(
      'SELECT DISTINCT INDEX_NAME FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?',
      ['knowledge_bases', 'idx_kb_creator']
    );
    assert.equal(idxBack.length, 1, 'idx_kb_creator 必须被补回来');

    // 可选 3（#1332-bg-b）：回填留空用例——标题写了「回填留空」就得真造一行 creator_id = ''。
    // FK fk_kb_creator 会拦 id 不存在的值（errno 1452，历史行是先有数据后加的 FK），故插行时
    // 短暂关 FK 检查模拟遗留态；回填后的值指向真用户，FK 自然成立。
    const [userRows] = await conn.execute('SELECT id FROM users ORDER BY created_at ASC LIMIT 1');
    assert.ok(userRows.length > 0, '演练库必须至少有一个用户');
    const drillUserId = userRows[0].id;
    await conn.execute('SET FOREIGN_KEY_CHECKS = 0');
    await conn.execute(
      `INSERT INTO knowledge_bases (id, name, owner_id, creator_id) VALUES ('__drill_a2_backfill__', '回填留空演练行', ?, '')`,
      [drillUserId]
    );
    await conn.execute('SET FOREIGN_KEY_CHECKS = 1');
    assert.equal(await STEP_A2.check(conn), false, '存在 creator_id = \'\' 的行必须判 pending');
    await STEP_A2.migrate(conn);
    assert.equal(await STEP_A2.check(conn), true, '回填完成后 check 必须转 true');
    const [backfilled] = await conn.execute('SELECT creator_id FROM knowledge_bases WHERE id = ?', ['__drill_a2_backfill__']);
    assert.equal(backfilled[0].creator_id, drillUserId, 'creator_id 必须被回填为 owner_id');
  } finally {
    await conn.execute('DELETE FROM knowledge_bases WHERE id = ?', ['__drill_a2_backfill__']);
    await conn.execute('CREATE INDEX IF NOT EXISTS idx_kb_creator ON knowledge_bases(creator_id)');
    const [still] = await conn.execute(
      "SELECT COUNT(*) n FROM information_schema.table_constraints WHERE table_schema = DATABASE() AND table_name = 'knowledge_bases' AND constraint_name = 'fk_kb_creator'"
    );
    if (Number(still[0].n) === 0) {
      await conn.execute('ALTER TABLE knowledge_bases ADD CONSTRAINT fk_kb_creator FOREIGN KEY (creator_id) REFERENCES users(id) ON DELETE CASCADE');
    }
    await conn.end();
  }
});

test('连库 A3：只加了部分列 / 留下 NULL transport_type ⇒ check false ⇒ migrate 补齐', { skip: SKIP_DB }, async () => {
  const conn = await openDb();
  try {
    assert.equal(await STEP_A3.check(conn), true, '演练库起点应是齐备态');
    await conn.execute('ALTER TABLE mcp_servers DROP COLUMN headers');
    assert.equal(await STEP_A3.check(conn), false);
    await STEP_A3.migrate(conn);
    assert.equal(await STEP_A3.check(conn), true);

    await conn.execute("INSERT INTO mcp_servers (id, name, command, transport_type) VALUES ('__drill_a3__', 'drill', 'noop', NULL)");
    assert.equal(await STEP_A3.check(conn), false, '存在 transport_type IS NULL 的行必须判 pending');
    await STEP_A3.migrate(conn);
    assert.equal(await STEP_A3.check(conn), true);
  } finally {
    await conn.execute('DELETE FROM mcp_servers WHERE id = ?', ['__drill_a3__']);
    await conn.execute('ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS headers TEXT NULL');
    await conn.end();
  }
});

test('连库 A4：索引没加 / _status 还在 ⇒ check false ⇒ migrate 一次收敛（DROP 过的对象核实没了）', { skip: SKIP_DB }, async () => {
  const conn = await openDb();
  try {
    assert.equal(await STEP_A4.check(conn), true, '演练库起点应是齐备态');
    await conn.execute('DROP INDEX idx_app_status ON mini_app_rows');
    assert.equal(await STEP_A4.check(conn), false);
    await STEP_A4.migrate(conn);
    assert.equal(await STEP_A4.check(conn), true);

    await conn.execute("ALTER TABLE mini_app_rows ADD COLUMN _status VARCHAR(64) DEFAULT 'pending_ocr'");
    assert.equal(await STEP_A4.check(conn), false, '_status 还在必须判 pending');
    await STEP_A4.migrate(conn);
    assert.equal(await STEP_A4.check(conn), true);
    assert.equal(await scalar(conn, 'SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?', ['mini_app_rows', '_status']), 0);
  } finally {
    await conn.execute('ALTER TABLE mini_app_rows DROP COLUMN IF EXISTS _status');
    await conn.execute('CREATE INDEX IF NOT EXISTS idx_app_status ON mini_app_rows(app_id, status)');
    await conn.end();
  }
});

test('连库 A5：工具行缺任一 ⇒ check false；migrate 半途崩不留 0 行，齐备后 check true', { skip: SKIP_DB }, async () => {
  const conn = await openDb();
  try {
    assert.equal(await STEP_A5.check(conn), true, '演练库起点应是齐备态');
    await conn.execute("DELETE FROM skill_tools WHERE id = 'st-anchor-list-gap'");
    assert.equal(await STEP_A5.check(conn), false);
    await STEP_A5.migrate(conn);
    assert.equal(await STEP_A5.check(conn), true);

    // 半途崩：先把 write_anchor_result 行摸掉再插一条同主键的「占位行」（属于另一个技能，
    // 不会被本步的 DELETE 清掉），让第 12 条 INSERT 必撞主键；前面已 DELETE + 11 条 INSERT。
    await conn.execute("DELETE FROM skill_tools WHERE id = 'st-anchor-write'");
    await conn.execute(
      `INSERT INTO skill_tools (id, skill_id, name, description, parameters, script_path, created_at, updated_at)
       VALUES ('st-anchor-write', 'mcp-client', 'write_anchor_result', '半途崩占位行', '{}', 'index.js', NOW(), NOW())`,
      []
    );
    const rowsBeforeCrash = await scalar(conn, "SELECT COUNT(*) FROM skill_tools WHERE skill_id = 'skill-standard-anchor'");
    assert.equal(rowsBeforeCrash, 11, '起点：12 行里缺 write_anchor_result');
    await assert.rejects(() => STEP_A5.migrate(conn), /Duplicate entry|ER_DUP_ENTRY/i);
    assert.equal(
      await scalar(conn, "SELECT COUNT(*) FROM skill_tools WHERE skill_id = 'skill-standard-anchor'"),
      rowsBeforeCrash,
      '半途崩后该技能的工具行数必须回到崩溃前（事务回滚生效），绝不能是 0'
    );
    assert.equal(await STEP_A5.check(conn), false, '缺 write_anchor_result 时 check 仍应判 pending');
  } finally {
    await conn.execute("DELETE FROM skill_tools WHERE id = 'st-anchor-write' AND skill_id = 'mcp-client'");
    await STEP_A5.migrate(conn);
    await conn.end();
  }
});

test('连库：B/C 两个机制闸没把演练库打红（dry-run Pending 0 / Failed 0）', { skip: SKIP_DB }, async () => {
  const conn = await openDb();
  const logged = [];
  const originalLog = console.log;
  console.log = (...args) => logged.push(args.join(' '));
  let results;
  try {
    results = await runMigrationSteps(conn, { dryRun: true });
  } finally {
    console.log = originalLog;
    await conn.end();
  }
  assert.deepEqual(results.pending, [], `dry-run 必须 Pending 0，实际：${results.pending.join(', ')}`);
  assert.deepEqual(results.failed, [], `dry-run 必须 Failed 0，实际：${results.failed.map((f) => f.name).join(', ')}`);
});
