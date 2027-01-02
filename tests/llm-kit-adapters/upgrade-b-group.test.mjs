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
  normalizeColumnType,
  allFkTargetLists,
  DOC_REBUILD_CHUNK_COLUMNS,
  DOC_REBUILD_CHUNK_CONTENT,
  DOC_REBUILD_CHUNK_INDEXES,
  DOC_REBUILD_FKS,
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

// ==================== ⑤ doc platform core tables rebuild v2（#1332 方案 B‴）====================

/**
 * ⑤ 的库态机桩（方案 B‴ 重写）。旧世界（FOREIGN_KEY_CHECKS=0 + 7 张 DROP + 9 处 ADD FK
 * best-effort）已整体删除，本桩钉的是新世界：
 *   · check = 最终对象状态（两张表/新列/content 扩宽/chunk_type 可空/索引定义/FK 列对+删除规则）；
 *   · migrate = 幂等非破坏（V2 零破坏守卫：DROP TABLE / SET FOREIGN_KEY_CHECKS 直接拼红；
 *     DROP FOREIGN KEY / DROP INDEX 只允许出现在「同列错规则修复」与「同名错定义重建」）；
 *   · 孤立行/错前提 ⇒ 判已做过（不阻塞）。
 * state 形状：{ tables:Set, columns:{表:{列:{type,nullable}}}, indexes:{表:{名:{unique,columns}}},
 * fks:[{constraint,table,column,refTable,refColumn,deleteRule}], orphans:number }。
 */
function makeDocRebuildStub(state) {
  const calls = [];
  const destructive = []; // DROP FOREIGN KEY / DROP INDEX（允许但可见）；DROP TABLE/FK_CHECKS 直接抛
  return {
    state,
    calls,
    destructive,
    async execute(sql, params = []) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      calls.push(text);
      // V2 零破坏守卫（硬）：⑤ 不得再碰 DROP TABLE / FOREIGN_KEY_CHECKS。
      if (/^SET FOREIGN_KEY_CHECKS/.test(text)) throw new Error(`B‴ 零破坏守卫：⑤ 不得动 FOREIGN_KEY_CHECKS：${text}`);
      if (/^DROP TABLE/.test(text)) throw new Error(`B‴ 零破坏守卫：⑤ 不得 DROP TABLE：${text}`);
      // 信息塔查询（参数化）
      if (/SELECT TABLE_NAME FROM INFORMATION_SCHEMA\.TABLES/.test(text)) {
        return state.tables.has(params[1]) ? [[{ TABLE_NAME: params[1] }]] : [[]];
      }
      if (/SELECT COLUMN_NAME FROM INFORMATION_SCHEMA\.COLUMNS/.test(text)) {
        const col = (state.columns[params[1]] ?? {})[params[2]];
        return col ? [[{ COLUMN_NAME: params[2] }]] : [[]];
      }
      if (/SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM INFORMATION_SCHEMA\.COLUMNS/.test(text)) {
        const col = (state.columns[params[1]] ?? {})[params[2]];
        return col ? [[{ COLUMN_TYPE: col.type, IS_NULLABLE: col.nullable ? 'YES' : 'NO', COLUMN_DEFAULT: null }]] : [[]];
      }
      // getColumnType（#1332 five-d：migrate 对「列在但定义不符」的列读现有类型分流 MODIFY/报错）
      if (/SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA\.COLUMNS/.test(text)) {
        const col = (state.columns[params[1]] ?? {})[params[2]];
        return col ? [[{ COLUMN_TYPE: col.type }]] : [[]];
      }
      // chunk_type 放宽前的元查询（必修 2：保留现有 COLUMN_TYPE/注释；表/列名是实现内插的字面量）
      if (/SELECT COLUMN_TYPE, COLUMN_COMMENT FROM INFORMATION_SCHEMA\.COLUMNS/.test(text)) {
        const [, table, column] = text.match(/TABLE_NAME = '(\w+)' AND COLUMN_NAME = '(\w+)'/);
        const col = (state.columns[table] ?? {})[column];
        return col ? [[{ COLUMN_TYPE: col.type, COLUMN_COMMENT: col.comment ?? '' }]] : [[]];
      }
      if (/SELECT INDEX_NAME FROM INFORMATION_SCHEMA\.STATISTICS/.test(text)) {
        return (state.indexes[params[1]] ?? {})[params[2]] ? [[{ INDEX_NAME: params[2] }]] : [[]];
      }
      if (/SELECT NON_UNIQUE, COLUMN_NAME FROM INFORMATION_SCHEMA\.STATISTICS/.test(text)) {
        const def = (state.indexes[params[1]] ?? {})[params[2]];
        if (!def) return [[]];
        return [def.columns.map((column, i) => ({ NON_UNIQUE: def.unique ? 0 : 1, COLUMN_NAME: column, SEQ_IN_INDEX: i + 1 }))];
      }
      // fkRelationshipPresent（核列对 + DELETE_RULE）
      if (/JOIN INFORMATION_SCHEMA\.REFERENTIAL_CONSTRAINTS/.test(text)) {
        const [, table, column, refTable, refColumn, deleteRule] = params;
        const hit = state.fks.some((fk) => fk.table === table && fk.column === column
          && fk.refTable === refTable && fk.refColumn === refColumn && fk.deleteRule === deleteRule);
        return hit ? [[{ 1: 1 }]] : [[]];
      }
      // getForeignKeyNamesForColumn（ensureFkRelationship 拆同列旧 FK 前的问题）
      if (/SELECT DISTINCT CONSTRAINT_NAME/.test(text)) {
        const [, table, column] = params;
        return [state.fks.filter((fk) => fk.table === table && fk.column === column).map((fk) => ({ CONSTRAINT_NAME: fk.constraint }))];
      }
      if (/AS orphan_count/.test(text)) return [[{ orphan_count: state.orphans ?? 0 }]];
      if (/AS row_count FROM document_chunks/.test(text)) return [[{ row_count: 256 }]];
      // DDL 变更（字符串内插，无参数）
      const create = text.match(/^CREATE TABLE IF NOT EXISTS (\w+) \(/);
      if (create) {
        state.tables.add(create[1]);
        state.columns[create[1]] ??= {
          id: { type: 'varchar(32)', nullable: false },
          revision_id: { type: 'varchar(32)', nullable: false },
        };
        return [[]];
      }
      const addCol = text.match(/^ALTER TABLE document_chunks ADD COLUMN (\w+) ([A-Za-z]+(?:\(\d+\))?) (NULL|NOT NULL)/);
      if (addCol) {
        state.columns.document_chunks[addCol[1]] = { type: addCol[2].toLowerCase(), nullable: addCol[3] === 'NULL' };
        return [[]];
      }
      if (/^ALTER TABLE document_chunks MODIFY COLUMN content LONGTEXT/.test(text)) {
        state.columns.document_chunks.content = { type: 'longtext', nullable: true };
        return [[]];
      }
      if (/^ALTER TABLE document_chunks MODIFY COLUMN chunk_type/.test(text)) {
        // #1332 five-d 必修 2：MODIFY 现在原样复用当前 COLUMN_TYPE/注释，桩也按语句回写（不再写死形状）
        const m = text.match(/^ALTER TABLE document_chunks MODIFY COLUMN chunk_type (\S+) NULL DEFAULT NULL(?: COMMENT '(.*)')?$/);
        state.columns.document_chunks.chunk_type = { type: m[1].toLowerCase(), nullable: true, comment: m[2] ?? '' };
        return [[]];
      }
      // #1332 five-e 可选 2：5 列循环的「类型一致仅可空性不符 ⇒ MODIFY 放宽」分支。
      // 实现发 `ALTER TABLE document_chunks MODIFY COLUMN ${col.add}`（col.add = 完整列定义，自带
      // COMMENT）；此前桩会把它落到「未预期的 SQL」抛错 ⇒ 桩与实现不同步。按语句回写
      // type（小写）/nullable/comment，与实现同源。
      const modCol = text.match(/^ALTER TABLE document_chunks MODIFY COLUMN (\w+) ([A-Za-z]+(?:\(\d+\))?) (NULL|NOT NULL)(?: COMMENT '(.*)')?$/);
      if (modCol) {
        state.columns.document_chunks[modCol[1]] = {
          type: modCol[2].toLowerCase(),
          nullable: modCol[3] === 'NULL',
          comment: modCol[4] ?? '',
        };
        return [[]];
      }
      const dropIdx = text.match(/^ALTER TABLE document_chunks DROP INDEX `(\w+)`/);
      if (dropIdx) {
        destructive.push(text);
        delete (state.indexes.document_chunks ?? {})[dropIdx[1]];
        return [[]];
      }
      const addIdx = text.match(/^ALTER TABLE document_chunks ADD (UNIQUE )?INDEX `(\w+)` \(([^)]+)\)/);
      if (addIdx) {
        (state.indexes.document_chunks ??= {})[addIdx[2]] = {
          unique: Boolean(addIdx[1]),
          columns: addIdx[3].split(', ').map((c) => c.replaceAll('`', '')),
        };
        return [[]];
      }
      if (/ALTER TABLE `(\w+)` DROP FOREIGN KEY `(\w+)`/.test(text)) {
        const [, table, name] = text.match(/ALTER TABLE `(\w+)` DROP FOREIGN KEY `(\w+)`/);
        destructive.push(text);
        state.fks = state.fks.filter((fk) => !(fk.table === table && fk.constraint === name));
        return [[]];
      }
      const addFk = text.match(/ALTER TABLE `(\w+)` ADD CONSTRAINT `(\w+)` FOREIGN KEY \(`(\w+)`\) REFERENCES `(\w+)` \(`(\w+)`\) ON DELETE ([A-Z ]+?) ON UPDATE ([A-Z ]+)$/);
      if (addFk) {
        state.fks.push({
          constraint: addFk[2], table: addFk[1], column: addFk[3],
          refTable: addFk[4], refColumn: addFk[5], deleteRule: addFk[6],
        });
        return [[]];
      }
      throw new Error(`未预期的 SQL: ${text.slice(0, 120)}`);
    },
  };
}

/** 齐备态（v2 收敛库）的桩状态：⑤ 的 check 必须 true。 */
function docRebuildConvergedState() {
  const col = (type, nullable) => ({ type, nullable });
  return {
    tables: new Set(['documents', 'document_collections', 'document_revisions', 'document_chunks',
      'doc_document_tags', 'doc_tags', 'doc_compare_runs', 'doc_compare_items', 'app_doc_bindings',
      'document_outlines', 'doc_process_runs']),
    columns: {
      documents: { id: col('varchar(32)', false) },
      document_collections: { id: col('varchar(32)', false) },
      document_revisions: { id: col('varchar(32)', false) },
      doc_tags: { id: col('varchar(32)', false) },
      document_outlines: { id: col('varchar(32)', false) },
      doc_process_runs: { id: col('varchar(32)', false) },
      document_chunks: {
        id: col('varchar(32)', false),
        revision_id: col('varchar(32)', false),
        outline_id: col('varchar(32)', true),
        title: col('varchar(500)', true),
        content: col('longtext', true),
        seq: col('int', false),
        from_line: col('int', true),
        to_line: col('int', true),
        text_hash: col('varchar(128)', true),
        byte_count: col('int', true),
        token_count: col('int', true),
        embedding_status: col("enum('pending','processing','ready','error')", false),
        embedding_model_id: col('varchar(32)', true),
      },
      doc_document_tags: { document_id: col('varchar(32)', false), tag_id: col('varchar(32)', false) },
      doc_compare_runs: {
        document_id: col('varchar(32)', false),
        base_version_id: col('varchar(32)', false),
        target_version_id: col('varchar(32)', false),
      },
      doc_compare_items: { base_unit_id: col('varchar(32)', true), target_unit_id: col('varchar(32)', true) },
      app_doc_bindings: { document_id: col('varchar(32)', false), current_revision_id: col('varchar(32)', true) },
    },
    indexes: {
      document_chunks: {
        uk_revision_seq: { unique: true, columns: ['revision_id', 'seq'] },
        idx_chunk_revision: { unique: false, columns: ['revision_id'] },
        idx_chunk_emb_status: { unique: false, columns: ['embedding_status'] },
        idx_chunk_outline: { unique: false, columns: ['outline_id'] },
      },
    },
    fks: DOC_REBUILD_FKS.map((fk) => ({ constraint: fk.name, ...fk })),
    orphans: 0,
  };
}

/**
 * 旧 ⑤ 崩在「前置 DROP 7 条 legacy FK 之后」+ document_chunks 仍是 v1 的半途库（方案 B‴
 * 验收 V3 的现场）：两张新表没落地、chunks 缺 5 列/content 还是 TEXT/chunk_type NOT NULL
 * 带 metadata/缺 idx_chunk_outline，除 fk_chunk_revision 外的 9 条目标 FK 全没。
 */
function docRebuildLegacyV1State() {
  const state = docRebuildConvergedState();
  state.tables.delete('document_outlines');
  state.tables.delete('doc_process_runs');
  const chunks = state.columns.document_chunks;
  for (const name of ['outline_id', 'from_line', 'to_line', 'text_hash', 'byte_count']) delete chunks[name];
  chunks.content = { type: 'text', nullable: true };
  chunks.chunk_type = { type: "enum('paragraph','chunk')", nullable: false, comment: '分段类型(两层结构)' };
  chunks.metadata = { type: 'json', nullable: true };
  delete state.indexes.document_chunks.idx_chunk_outline;
  state.fks = state.fks.filter((fk) => fk.constraint === 'fk_chunk_revision');
  return state;
}

test('⑤ B‴ check 桩极性：齐备⇒true；缺表/缺列/content 未扩宽/chunk_type 不可空/同名索引定义不对/缺 FK⇒false；缺表 vacuous、孤立行挡住⇒true', async () => {
  // 齐备态
  assert.equal(await STEP_REBUILD_V2.check(makeDocRebuildStub(docRebuildConvergedState())), true);

  const mutate = (fn) => { const s = docRebuildConvergedState(); fn(s); return makeDocRebuildStub(s); };
  // 两张表缺一 ⇒ pending
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => s.tables.delete('document_outlines'))), false);
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => s.tables.delete('doc_process_runs'))), false);
  // v1 的 5 列缺一 / 类型不对 / content 还是 TEXT / chunk_type NOT NULL 残留 ⇒ pending
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => { delete s.columns.document_chunks.outline_id; })), false);
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => { s.columns.document_chunks.from_line.nullable = false; })), false);
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => { s.columns.document_chunks.content.type = 'text'; })), false);
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => { s.columns.document_chunks.chunk_type = { type: "enum('paragraph','chunk')", nullable: false }; })), false);
  // chunk_type 保留但已可空 ⇒ 不算未完成（不 DROP 只放宽的约定）
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => { s.columns.document_chunks.chunk_type = { type: "enum('paragraph','chunk')", nullable: true }; })), true);
  // 同名非唯一的 uk_revision_seq ⇒ pending（列序不对同理）
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => { s.indexes.document_chunks.uk_revision_seq = { unique: false, columns: ['revision_id', 'seq'] }; })), false);
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => { s.indexes.document_chunks.idx_chunk_outline.columns = ['text_hash']; })), false);
  // 缺 idx_chunk_outline（v1 库形状）⇒ pending
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => { delete s.indexes.document_chunks.idx_chunk_outline; })), false);
  // 同列错规则的外键：CASCADE 冒充 SET NULL ⇒ pending（fkRelationshipPresent 核 DELETE_RULE）
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => {
    s.fks = s.fks.map((fk) => (fk.constraint === 'fk_chunk_outline' ? { ...fk, deleteRule: 'CASCADE' } : fk));
  })), false);
  // 缺 FK（数据可满足）⇒ pending；同一条被孤立行挡住 ⇒ 判已做过（不阻塞，notice 出口另有守卫）
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => { s.fks = s.fks.filter((fk) => fk.constraint !== 'fk_binding_revision'); })), false);
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => {
    s.fks = s.fks.filter((fk) => fk.constraint !== 'fk_chunk_outline');
    s.orphans = 1;
  })), true);
  // document_chunks 本身不在 ⇒ vacuous true（owner 是 create 步骤，⑤ 不建该表）
  assert.equal(await STEP_REBUILD_V2.check(mutate((s) => {
    s.tables.delete('document_chunks');
    s.fks = s.fks.filter((fk) => fk.table !== 'document_chunks' && fk.refTable !== 'document_chunks');
  })), true);
});

test('⑤ B‴ migrate 桩：v1 legacy 形状一次收敛；全程零 DROP / 零 FOREIGN_KEY_CHECKS；再跑幂等（V3+V2+V4）', async () => {
  const conn = makeDocRebuildStub(docRebuildLegacyV1State());
  const originalLog = console.log;
  console.log = () => {};
  try {
    assert.equal(await STEP_REBUILD_V2.check(conn), false, 'v1 半途态必须判 pending');
    await STEP_REBUILD_V2.migrate(conn);
    assert.equal(await STEP_REBUILD_V2.check(conn), true, '一次 migrate 后必须收敛');
    assert.deepEqual(conn.destructive, [], 'legacy 收敛路径不得出现任何 DROP FOREIGN KEY / DROP INDEX');

    const ddl = conn.calls.filter((c) => !/^SELECT/.test(c));
    assert.ok(conn.calls.some((c) => /^CREATE TABLE IF NOT EXISTS document_outlines \(/.test(c)), '缺的两张表必须用同一份常量补（CREATE TABLE IF NOT EXISTS）');
    assert.ok(conn.calls.some((c) => /^CREATE TABLE IF NOT EXISTS doc_process_runs \(/.test(c)));
    for (const col of DOC_REBUILD_CHUNK_COLUMNS) {
      assert.ok(ddl.includes(`ALTER TABLE document_chunks ADD COLUMN ${col.add}`), `补列语句缺失：${col.name}`);
    }
    assert.ok(ddl.some((c) => /MODIFY COLUMN content LONGTEXT NULL/.test(c)), `content 必须扩宽为 LONGTEXT（目标 ${DOC_REBUILD_CHUNK_CONTENT.type}）`);
    assert.ok(ddl.some((c) => /MODIFY COLUMN chunk_type enum\('paragraph','chunk'\) NULL DEFAULT NULL COMMENT '分段类型\(两层结构\)'/.test(c)), 'chunk_type 必须放宽可空（不 DROP），且原样保留当前 COLUMN_TYPE 与注释（#1332 five-d 必修 2：不硬编码 ENUM/注释）');
    assert.ok(!ddl.some((c) => /DROP COLUMN/.test(c)), 'chunk_type/metadata 不 DROP');
    assert.ok(ddl.some((c) => /ADD INDEX `idx_chunk_outline` \(`outline_id`\)/.test(c)), '缺的 idx_chunk_outline 必须补');
    for (const idx of DOC_REBUILD_CHUNK_INDEXES) {
      assert.ok(conn.state.indexes.document_chunks[idx.name], `收敛后索引必须齐备：${idx.name}`);
    }
    const adds = ddl.filter((c) => /ADD CONSTRAINT/.test(c));
    assert.deepEqual(
      adds.map((c) => c.match(/ADD CONSTRAINT `(\w+)`/)[1]).sort(),
      DOC_REBUILD_FKS.map((fk) => fk.name).filter((n) => n !== 'fk_chunk_revision').sort(),
      '除已在的 fk_chunk_revision 外，10 条目标 FK 必须补齐剩下 9 条（V3：7 条 legacy FK 全回来）',
    );
    // 写入路径回归的桩面证明：chunk_type 保留且可空（真库回归在演练库/并行新测试里）
    assert.equal(conn.state.columns.document_chunks.chunk_type.nullable, true);
    assert.ok(conn.state.columns.document_chunks.metadata, 'metadata 保留不动');

    // V4 幂等：收敛后再跑一次 ⇒ 只剩 CREATE TABLE IF NOT EXISTS 空跑，零结构变更语句
    conn.calls.length = 0;
    await STEP_REBUILD_V2.migrate(conn);
    const ddl2 = conn.calls.filter((c) => !/^SELECT/.test(c));
    assert.deepEqual(ddl2.filter((c) => !/^CREATE TABLE IF NOT EXISTS/.test(c)), [], `二次 migrate 不得再发结构变更：${ddl2.join(' | ')}`);
    assert.equal(await STEP_REBUILD_V2.check(conn), true);
  } finally {
    console.log = originalLog;
  }
});

test('⑤ B‴ 桩 MODIFY 分支：legacy 库 from_line 在且 int NOT NULL ⇒ migrate 走 MODIFY 放宽（不是 ADD），桩回写后收敛（#1332 five-e 可选 2）', async () => {
  const state = docRebuildLegacyV1State();
  // 注入半途态（D1 的桩同构）：列在、类型仍是 int、只有可空性不符。
  state.columns.document_chunks.from_line = { type: 'int', nullable: false, comment: '起始行号' };
  const conn = makeDocRebuildStub(state);
  const originalLog = console.log;
  console.log = () => {};
  try {
    assert.equal(await STEP_REBUILD_V2.check(conn), false, 'from_line NOT NULL（类型一致、仅可空性不符）必须判 pending');
    // 桩若没同步实现的新 MODIFY 分支，这里会直接撞「未预期的 SQL」抛错。
    await STEP_REBUILD_V2.migrate(conn);
    const ddl = conn.calls.filter((c) => !/^SELECT/.test(c));
    assert.ok(
      ddl.some((c) => /^ALTER TABLE document_chunks MODIFY COLUMN from_line INT NULL COMMENT '起始行号'$/.test(c)),
      `列在、仅可空性不符 ⇒ 必须复用 col.add 发 MODIFY 放宽，实际：${ddl.join(' | ')}`,
    );
    assert.ok(!ddl.some((c) => /ADD COLUMN from_line/.test(c)), '列已在 ⇒ 不得再发 ADD COLUMN from_line');
    const relaxed = conn.state.columns.document_chunks.from_line;
    assert.equal(relaxed.type, 'int', '类型原样保留（按语句回写）');
    assert.equal(relaxed.nullable, true, '可空性按语句放宽');
    assert.equal(relaxed.comment, '起始行号', '语句里带的 COMMENT 一并回写（与实现一致）');
    assert.equal(await STEP_REBUILD_V2.check(conn), true, '放宽后整步必须收敛');
  } finally {
    console.log = originalLog;
  }
});

test('⑤ B‴ 同列错规则 FK：按列 DROP 再按目标规则 ADD，不留双外键（验收 4）', async () => {
  const state = docRebuildConvergedState();
  state.fks = state.fks.map((fk) => (fk.constraint === 'fk_chunk_outline' ? { ...fk, deleteRule: 'CASCADE' } : fk));
  const conn = makeDocRebuildStub(state);
  const originalLog = console.log;
  console.log = () => {};
  try {
    assert.equal(await STEP_REBUILD_V2.check(conn), false, 'CASCADE 冒充 SET NULL 必须判 pending');
    await STEP_REBUILD_V2.migrate(conn);
    assert.deepEqual(conn.destructive.length, 1, `只能拆掉错规则那一条：${conn.destructive.join(' | ')}`);
    assert.match(conn.destructive[0], /DROP FOREIGN KEY `fk_chunk_outline`/);
    const outlineFks = conn.state.fks.filter((fk) => fk.table === 'document_chunks' && fk.column === 'outline_id');
    assert.equal(outlineFks.length, 1, 'outline_id 上必须恰好一条外键（不留双外键）');
    assert.equal(outlineFks[0].deleteRule, 'SET NULL', '留下的那条必须按目标规则');
    assert.equal(await STEP_REBUILD_V2.check(conn), true);
  } finally {
    console.log = originalLog;
  }
});

test('⑤ B‴ 故障注入：建表/补列/改类型/改可空/建索引/加 FK 各边界首次失败⇒记 failed，重跑自愈且 check true（验收 3）', async () => {
  const boundaries = [
    /^CREATE TABLE IF NOT EXISTS document_outlines \(/,
    /^ALTER TABLE document_chunks ADD COLUMN outline_id/,
    /^ALTER TABLE document_chunks MODIFY COLUMN content/,
    /^ALTER TABLE document_chunks MODIFY COLUMN chunk_type/,
    /^ALTER TABLE document_chunks ADD INDEX `idx_chunk_outline`/,
    /ADD CONSTRAINT `fk_binding_revision`/,
  ];
  const originalLog = console.log;
  console.log = () => {};
  try {
    for (const boundary of boundaries) {
      const inner = makeDocRebuildStub(docRebuildLegacyV1State());
      let fired = false;
      const conn = {
        state: inner.state,
        async execute(sql, params) {
          const text = String(sql).replace(/\s+/g, ' ').trim();
          if (!fired && boundary.test(text)) {
            fired = true;
            throw new Error(`注入失败 @ ${text.slice(0, 60)}`);
          }
          return inner.execute(sql, params);
        },
      };
      // 手动编排两轮（不走 runMigrationSteps：它的失败归类另有 C 组用例钉），语义等价：
      // check=false（待做）→ migrate 抱错 ⇒ 本轮 failed；下一轮从半途态重新 check ⇒ 自愈。
      const round = async () => {
        if (await STEP_REBUILD_V2.check(conn)) return { applied: true, done: true }; // 已收敛 ⇒ 本轮无活（skipped 语义）
        try {
          await STEP_REBUILD_V2.migrate(conn);
        } catch {
          return { applied: false, done: await STEP_REBUILD_V2.check(conn) };
        }
        return { applied: true, done: await STEP_REBUILD_V2.check(conn) };
      };
      const r1 = await round();
      assert.equal(r1.applied, false, `${boundary.source}：首轮 migrate 必须抱错（不能被吞）`);
      assert.equal(r1.done, false, `${boundary.source}：半途态 check 仍须 pending`);
      const r2 = await round();
      assert.equal(r2.applied, true);
      assert.equal(r2.done, true, `${boundary.source}：重跑后必须收敛（半途态自愈）`);
      assert.ok(fired, `注入点未被触发：${boundary.source}`);
    }
  } finally {
    console.log = originalLog;
  }
});

test('⑤ B‴ 静态守卫：check/migrate 共用规格常量，旧机制归零，单一 DDL 来源，notice 清单已注册', async () => {
  const checkSrc = STEP_REBUILD_V2.check.toString();
  const migrateSrc = STEP_REBUILD_V2.migrate.toString();
  assert.match(checkSrc, /findUnsatisfiedFkTargets/, 'check 必须走目标清单共用谓词');
  assert.ok(checkSrc.includes('DOC_REBUILD_FKS'), 'check 必须引用 DOC_REBUILD_FKS');
  assert.match(checkSrc, /hasColumnDefinition/);
  assert.match(checkSrc, /hasIndexDefinition/);
  for (const banned of [/DROP TABLE/, /SET FOREIGN_KEY_CHECKS/, /safeExecute/, /dropForeignKeyIfExists/, /fkRelationshipPresent\(/]) {
    assert.ok(!banned.test(migrateSrc), `⑤ migrate 不得再出现旧机制：${banned}`);
    assert.ok(!banned.test(checkSrc), `⑤ check 不得自写 FK 判定：${banned}`);
  }
  assert.ok(migrateSrc.includes('DOC_REBUILD_FKS') && migrateSrc.includes('ensureFkRelationship'), 'migrate 必须走同一份目标清单 + 公共补齐原语');

  // #1332 five-e 可选 1：chunk_type 的 MODIFY 不得退回硬编码取值域/硬编码注释（five-d 必修 2 的
  // bug 源头）。抓这个 bug 的连库用例（D3，upgrade-doc-rebuild-v2）平时全 skip（DB_NAME 不在
  // 演练库白名单），静态守卫才是常驻护栏。
  // 在**去注释后的源码**上匹配（migrate.toString() 含 JS 注释，注释里引用历史字面量不该被误伤）；
  // 正则不写右括号 + `\s*` 可跨行，`ENUM(\n 'paragraph',\n 'chunk'` 这类写法也能咬住。
  // 边界：只盯 migrate 这一层——若将来挪进模块级 helper，由 D3 连库用例作第二道闸。
  const migrateSrcNoComments = migrateSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.ok(!/ENUM\(\s*'paragraph'\s*,\s*'chunk'/i.test(migrateSrcNoComments), '⑤ migrate 不得再硬编码 chunk_type 的 ENUM 取值域（#1332 five-d 必修 2）');
  assert.ok(!/COMMENT '分段类型/.test(migrateSrcNoComments), '⑤ migrate 不得硬编码 chunk_type 注释（#1332 five-d 必修 2）');

  // 单一 DDL 来源：两张表在 create 步骤与 ⑤ 引用同一份常量
  const outlinesCreate = findStep('document_outlines table create').migrate.toString();
  const runsCreate = findStep('doc_process_runs table create').migrate.toString();
  assert.ok(outlinesCreate.includes('DDL_DOCUMENT_OUTLINES') && migrateSrc.includes('DDL_DOCUMENT_OUTLINES'), 'document_outlines DDL 必须单一来源');
  assert.ok(runsCreate.includes('DDL_DOC_PROCESS_RUNS') && migrateSrc.includes('DDL_DOC_PROCESS_RUNS'), 'doc_process_runs DDL 必须单一来源');

  // 规格片段与 document_chunks 建表原文逐字对齐（防双份 DDL 漂移）
  const chunksCreate = findStep('document_chunks table create').migrate.toString();
  for (const col of DOC_REBUILD_CHUNK_COLUMNS) {
    assert.ok(chunksCreate.includes(col.add), `⑤ 补列规格与建表原文漂移：${col.add}`);
  }
  assert.ok(chunksCreate.includes(`content ${'LONGTEXT NULL'}`), 'content 目标形状与建表原文漂移');
  assert.ok(chunksCreate.includes('INDEX idx_chunk_outline (outline_id)'), '⑤ 目标索引与建表原文漂移');
  assert.ok(chunksCreate.includes('CONSTRAINT fk_chunk_outline FOREIGN KEY (outline_id) REFERENCES document_outlines(id) ON DELETE SET NULL'), '⑤ 目标 FK 与建表原文漂移');
  // app_doc_bindings 的 create DDL 必须自带 fk_binding_revision（新装库不再依赖 ⑤）
  assert.ok(
    findStep('app_doc_bindings table create').migrate.toString().includes('CONSTRAINT fk_binding_revision FOREIGN KEY (current_revision_id) REFERENCES document_revisions(id) ON DELETE SET NULL'),
    'app_doc_bindings 建表步骤必须自带 fk_binding_revision',
  );
  // 目标 FK 全部注册进 notice 出口清单（孤立行态可见）
  const registered = new Set(allFkTargetLists().map((fk) => `${fk.name}|${fk.table}|${fk.column}`));
  for (const fk of DOC_REBUILD_FKS) {
    assert.ok(registered.has(`${fk.name}|${fk.table}|${fk.column}`), `${fk.name} 未注册进 allFkTargetLists()`);
  }
  // 列比较 helper 归一化（第 4 条）：小写 + 去整数显示宽度，不动 decimal 精度/enum 字面
  assert.equal(normalizeColumnType('INT(11)'), 'int');
  assert.equal(normalizeColumnType('varchar(32)'), 'varchar(32)');
  assert.equal(normalizeColumnType('  LONGTEXT '), 'longtext');
  assert.equal(normalizeColumnType('decimal(10,2)'), 'decimal(10,2)');
  assert.equal(normalizeColumnType("ENUM('paragraph','chunk')"), "enum('paragraph','chunk')");
  // 公共原语升级已发生（第 3 条）：不另写一份「FK 对不对」
  const { fkRelationshipPresent } = await import('../../scripts/upgrade-database.js');
  const fkSrc = fkRelationshipPresent.toString();
  assert.match(fkSrc, /REFERENTIAL_CONSTRAINTS/);
  assert.match(fkSrc, /DELETE_RULE/);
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
