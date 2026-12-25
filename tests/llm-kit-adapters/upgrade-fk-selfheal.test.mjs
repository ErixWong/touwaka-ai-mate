/**
 * issue #1332：三个「先删后建外键」步骤的**自愈**集成测试（连库）。
 *
 * 只在 DB_NAME=touwaka_verify1332（专供本次的改名演练库）时真跑；否则整档 skip 且不算失败
 * —— 沿用 tests/id-seed-shape.test.mjs 的「无库跳过不失败」写法（skipIfAbsent + t.skip）。
 *
 * 为什么在演练库上做 DROP/ADD：本测试会真 `DROP FOREIGN KEY` 再让脚本补回（改结构），这只
 * 允许发生在演练库，不允许碰开发库 touwaka_mate。
 *
 * 跑法：DB_NAME=touwaka_verify1332 <env> node --test tests/llm-kit-adapters/upgrade-fk-selfheal.test.mjs
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import {
  MIGRATIONS,
  TARGET_FKS_1326,
  EXTENSION_TABLE_FKS,
  ATTACHMENTS_CREATED_BY_FK,
  findUnsatisfiedFkTargets,
  fkRelationshipPresent,
  ensureFkRelationship,
} from '../../scripts/upgrade-database.js';

const DB_NAME = process.env.DB_NAME || '';
// 只有改名演练库才真跑；开发库/测试库/无库都整档 skip（且不算失败）。
const live = process.env.DB_PASSWORD && DB_NAME === 'touwaka_verify1332';

const connection = live
  ? await mysql.createConnection({
      host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: DB_NAME,
    })
  : null;

function skipIfAbsent(t) {
  if (!connection) {
    t.skip('仅 DB_NAME=touwaka_verify1332 时真跑（其余环境整档 skip，不算失败）');
    return true;
  }
  return false;
}

async function hasTable(name) {
  const [rows] = await connection.execute(
    `SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=? LIMIT 1`,
    [DB_NAME, name]);
  return rows.length > 0;
}

/** 按关系找到该 FK 在**本库**的真实约束名（auto 命名跨库不稳定，不能假设清单里的 name）。 */
async function actualConstraintName(fk) {
  const [rows] = await connection.execute(
    `SELECT CONSTRAINT_NAME n FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME=?
        AND REFERENCED_TABLE_NAME=? AND REFERENCED_COLUMN_NAME=? LIMIT 1`,
    [DB_NAME, fk.table, fk.column, fk.refTable, fk.refColumn]);
  return rows.length ? rows[0].n : null;
}

async function dropFkByRelationship(fk) {
  const name = await actualConstraintName(fk);
  if (name) await connection.execute(`ALTER TABLE \`${fk.table}\` DROP FOREIGN KEY \`${name}\``);
  return name;
}

const WIDEN_STEP = MIGRATIONS.find((m) => m.name === 'widen id columns to varchar(32) (#1326)');
const ATTACH_STEP = MIGRATIONS.find((m) => m.name === 'attachments.created_by length upgrade');
const EXT_STEP = MIGRATIONS.find((m) => m.name === 'app_invoice/contract extension tables FK migrate to autonomous tables');

// 收尾：只能有**一个** after——实测 node:test 的顶层 after 按**注册顺序**执行（非 LIFO），
// 所以“先关连接”的 hook 排在前面时，后面的恢复 hook 会拿着已关的连接报错并被
// 空 catch 吞掉（#1332 评审：恢复从来没生效过）。故：先取证并恢复，最后才关连接。
after(async () => {
  if (!connection) return;
  const problems = [];
  for (const fk of [...TARGET_FKS_1326, ...EXTENSION_TABLE_FKS, ATTACHMENTS_CREATED_BY_FK]) {
    try {
      if (!(await hasTable(fk.table)) || !(await hasTable(fk.refTable))) continue;
      if (await fkRelationshipPresent(connection, fk)) continue;
      await ensureFkRelationship(connection, fk);
      problems.push(`收尾补回了 ${fk.table}.${fk.column} → ${fk.refTable}（说明有用例没自己恢复现场）`);
    } catch (error) {
      problems.push(`收尾恢复 ${fk.table}.${fk.column} 失败：${error.message}`);
    }
  }
  // 清理失败不许静默吞：打出来，但仍先关连接再决定是否弄红整个档（连接泄漏比弄红更糟）。
  for (const line of problems) console.warn(`  ⚠ [${DB_NAME}] ${line}`);
  await connection.end();
});

test('#1326：DROP 一条目标外键 → 共用谓词判未达标 → ensureFkRelationship 按规则补回', async (t) => {
  if (skipIfAbsent(t)) return;
  const fk = TARGET_FKS_1326.find((x) => x.name === 'fk_position_department');
  assert.ok(fk);
  if (!(await hasTable(fk.table)) || !(await hasTable(fk.refTable))) return t.skip('两端表未齐备');

  assert.ok(await fkRelationshipPresent(connection, fk), '前置：目标外键关系应在');
  assert.equal((await findUnsatisfiedFkTargets(connection, [fk])).length, 0, '前置：应判已达标');

  await dropFkByRelationship(fk);
  try {
    assert.ok(!(await fkRelationshipPresent(connection, fk)), 'DROP 后关系应消失');

    const missing = await findUnsatisfiedFkTargets(connection, [fk]);
    assert.equal(missing.length, 1, 'DROP 后应判未达标（可自愈）');
    assert.equal(missing[0].name, fk.name);

    await ensureFkRelationship(connection, fk);
    assert.ok(await fkRelationshipPresent(connection, fk), '补回后关系应恢复');
    assert.equal((await findUnsatisfiedFkTargets(connection, [fk])).length, 0, '补回后应判已达标');
  } finally {
    // 中途断言失败也不能把演练库留在缺 FK 态（#1332 评审：本用例原本没有 finally）。
    if (!(await fkRelationshipPresent(connection, fk))) {
      await ensureFkRelationship(connection, fk).catch((error) => {
        console.warn(`  ⚠ 本用例收尾补回失败：${error.message}`);
      });
    }
  }
});

test('#1326：DROP 目标外键 → widen 步骤 check 变 pending → 补回后 check 回 done', async (t) => {
  if (skipIfAbsent(t)) return;
  const fk = TARGET_FKS_1326.find((x) => x.name === 'fk_position_department');
  if (!(await hasTable(fk.table)) || !(await hasTable(fk.refTable))) return t.skip('两端表未齐备');

  assert.equal(await WIDEN_STEP.check(connection), true, '前置：widen check 应为 done');
  await dropFkByRelationship(fk);
  try {
    assert.equal(await WIDEN_STEP.check(connection), false, 'DROP 目标外键后 widen check 应 pending');
  } finally {
    await ensureFkRelationship(connection, fk);
  }
  assert.equal(await WIDEN_STEP.check(connection), true, '补回后 widen check 应回 done');
});

test('attachments.created_by：DROP 目标外键 → check pending → 补回 → done', async (t) => {
  if (skipIfAbsent(t)) return;
  const fk = ATTACHMENTS_CREATED_BY_FK;
  if (!(await hasTable(fk.table)) || !(await hasTable(fk.refTable))) return t.skip('两端表未齐备');

  assert.equal(await ATTACH_STEP.check(connection), true, '前置：attachments check 应为 done');
  await dropFkByRelationship(fk);
  try {
    assert.equal(await ATTACH_STEP.check(connection), false, 'DROP created_by 外键后 check 应 pending');
    await ensureFkRelationship(connection, fk);
  } finally {
    if (!(await fkRelationshipPresent(connection, fk))) await ensureFkRelationship(connection, fk);
  }
  assert.equal(await ATTACH_STEP.check(connection), true, '补回后 attachments check 应回 done');
});

test('扩展表 FK：两端表都在且数据可满足时缺目标外键 → check pending', async (t) => {
  if (skipIfAbsent(t)) return;
  // 选一个两端表都在、且无孤立行（数据可满足）的扩展表目标做验证；都不满足则 skip。
  let target = null;
  for (const fk of EXTENSION_TABLE_FKS) {
    if (!(await hasTable(fk.table)) || !(await hasTable(fk.refTable))) continue;
    const [orph] = await connection.execute(
      `SELECT COUNT(*) c FROM \`${fk.table}\` c LEFT JOIN \`${fk.refTable}\` p ON c.\`${fk.column}\`=p.\`${fk.refColumn}\` WHERE c.\`${fk.column}\` IS NOT NULL AND p.\`${fk.refColumn}\` IS NULL`);
    if (Number(orph[0].c) === 0) { target = fk; break; }
  }
  if (!target) return t.skip('无「两端表都在且无孤立行」的扩展表目标可测');

  assert.ok(await EXT_STEP.check(connection), '前置：扩展表 check 应为 done');
  await dropFkByRelationship(target);
  try {
    assert.equal(await EXT_STEP.check(connection), false, `DROP ${target.name} 关系后扩展表 check 应 pending`);
    await ensureFkRelationship(connection, target);
  } finally {
    if (!(await fkRelationshipPresent(connection, target))) await ensureFkRelationship(connection, target);
  }
  assert.equal(await EXT_STEP.check(connection), true, '补回后扩展表 check 应回 done');
});

/** 某子列上现存的全部外键（含指向哪个父表）。 */
async function fksOnColumn(fk) {
  const [rows] = await connection.execute(
    `SELECT CONSTRAINT_NAME, REFERENCED_TABLE_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME=? AND REFERENCED_TABLE_NAME IS NOT NULL`,
    [DB_NAME, fk.table, fk.column]);
  return rows;
}

test('#1332 评审回归：同列上指向「错父表」的外键 ⇒ 真跑 widen.migrate 必须替换成目标关系，不留双外键', async (t) => {
  if (skipIfAbsent(t)) return;
  const fk = TARGET_FKS_1326.find((x) => x.name === 'fk_position_department');
  assert.ok(fk);
  if (!(await hasTable(fk.table)) || !(await hasTable(fk.refTable))) return t.skip('两端表未齐备');

  const probeTable = 'probe_wrong_parents_1332';
  const probeFk = 'probe_fk_1332_wrong_parent';
  await connection.execute(`DROP TABLE IF EXISTS \`${probeTable}\``);
  await connection.execute(
    `CREATE TABLE \`${probeTable}\` (\`id\` VARCHAR(32) PRIMARY KEY) ENGINE=InnoDB`);
  try {
    // 把真父表主键灌进临时父表，保证这条「错父表 FK」本身建得起来（不是孤立态）。
    const [parents] = await connection.execute(`SELECT \`${fk.refColumn}\` id FROM \`${fk.refTable}\``);
    for (const p of parents) {
      await connection.execute(`INSERT INTO \`${probeTable}\` (\`id\`) VALUES (?)`, [p.id]);
    }
    await dropFkByRelationship(fk);
    await connection.execute(
      `ALTER TABLE \`${fk.table}\` ADD CONSTRAINT \`${probeFk}\` FOREIGN KEY (\`${fk.column}\`) ` +
      `REFERENCES \`${probeTable}\` (\`id\`) ON DELETE NO ACTION`);

    const wrongState = await fksOnColumn(fk);
    assert.deepEqual(
      wrongState.map(r => r.CONSTRAINT_NAME), [probeFk],
      '演练态前置：该列应只有错父表那一条外键');
    assert.equal(await WIDEN_STEP.check(connection), false, '演练态：widen check 应判 pending');

    // 真跑步骤的 migrate（不是只调 helper）——评审指出旧测试没覆盖真实 DROP/ADD 编排。
    await WIDEN_STEP.migrate(connection);

    const now = await fksOnColumn(fk);
    assert.equal(
      now.length, 1,
      `migrate 后该列只能留一条外键，实得 ${now.length} 条：` +
      now.map(r => `${r.CONSTRAINT_NAME}→${r.REFERENCED_TABLE_NAME}`).join(', '));
    assert.equal(now[0].REFERENCED_TABLE_NAME, fk.refTable, '留下的那条必须指向目标父表');
    assert.equal(await WIDEN_STEP.check(connection), true, 'migrate 后 check 应回 done');
  } finally {
    const now = await fksOnColumn(fk);
    for (const r of now) {
      if (!(await fkRelationshipPresent(connection, fk)) ||
          r.REFERENCED_TABLE_NAME === fk.refTable) continue;
      await connection.execute(`ALTER TABLE \`${fk.table}\` DROP FOREIGN KEY \`${r.CONSTRAINT_NAME}\``);
    }
    if (!(await fkRelationshipPresent(connection, fk))) {
      await ensureFkRelationship(connection, fk).catch((error) => {
        console.warn(`  ⚠ 本用例收尾补回目标外键失败：${error.message}`);
      });
    }
    await connection.execute(`DROP TABLE IF EXISTS \`${probeTable}\``);
  }
});
