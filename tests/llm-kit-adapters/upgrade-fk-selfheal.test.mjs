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

after(async () => { if (connection) await connection.end(); });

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

// 收尾：无论中途是否抛错，把被本文件删掉的关系补回，保持演练库干净。
after(async () => {
  if (!connection) return;
  for (const fk of [...TARGET_FKS_1326, ATTACHMENTS_CREATED_BY_FK]) {
    try {
      if (!(await hasTable(fk.table)) || !(await hasTable(fk.refTable))) continue;
      if (!(await fkRelationshipPresent(connection, fk))) await ensureFkRelationship(connection, fk);
    } catch { /* 收尾尽力而为 */ }
  }
});

test('#1326：DROP 一条目标外键 → 共用谓词判未达标 → ensureFkRelationship 按规则补回', async (t) => {
  if (skipIfAbsent(t)) return;
  const fk = TARGET_FKS_1326.find((x) => x.name === 'fk_position_department');
  assert.ok(fk);
  if (!(await hasTable(fk.table)) || !(await hasTable(fk.refTable))) return t.skip('两端表未齐备');

  assert.ok(await fkRelationshipPresent(connection, fk), '前置：目标外键关系应在');
  assert.equal((await findUnsatisfiedFkTargets(connection, [fk])).length, 0, '前置：应判已达标');

  await dropFkByRelationship(fk);
  assert.ok(!(await fkRelationshipPresent(connection, fk)), 'DROP 后关系应消失');

  const missing = await findUnsatisfiedFkTargets(connection, [fk]);
  assert.equal(missing.length, 1, 'DROP 后应判未达标（可自愈）');
  assert.equal(missing[0].name, fk.name);

  await ensureFkRelationship(connection, fk);
  assert.ok(await fkRelationshipPresent(connection, fk), '补回后关系应恢复');
  assert.equal((await findUnsatisfiedFkTargets(connection, [fk])).length, 0, '补回后应判已达标');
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
