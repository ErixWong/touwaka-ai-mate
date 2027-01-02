/**
 * Tests for the fs skill retirement (issue #1343, M2).
 *
 * 覆盖两件事（DESIGN §6-11）：
 *   1. upgrade-database 的 fs 下线迁移步骤 check 会收敛（新装库 / 已下线库都算完成），
 *      migrate 只做软下线（is_active = 0），且按技能 id 精确锁定、幂等。
 *   2. lib/retired-skills.js 的退役守卫认识 skills/fs（旧库残留行 / 旧 seed 不会再被暴露）。
 *
 * Usage:
 *   node --test tests/fs-skill-retirement.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { MIGRATIONS } from '../scripts/upgrade-database.js';
import { isRetiredSkill, retiredSkillSourcePaths } from '../lib/retired-skills.js';

const FS_SKILL_ID = 'mnbryh3fndf2lmerp216';
const MIGRATION_NAME = 'retire fs skill (moved to builtin tools)';

function findMigration() {
  const step = MIGRATIONS.find((migration) => migration.name === MIGRATION_NAME);
  if (!step) {
    assert.fail(`MIGRATIONS 里没有名为 "${MIGRATION_NAME}" 的步骤`);
  }
  return step;
}

/** 假 conn：execute 记下发出的 SQL，并回一个 mysql2 形状的 [rows, fields]。 */
function fakeConn(rows) {
  const conn = {
    calls: [],
    execute: async (sql) => {
      conn.calls.push(sql);
      return [rows, []];
    },
  };
  return conn;
}

test('MIGRATIONS 导出里能找到 fs 下线步骤', () => {
  assert.ok(Array.isArray(MIGRATIONS), 'MIGRATIONS 必须是数组');
  const step = findMigration();
  assert.equal(typeof step.check, 'function');
  assert.equal(typeof step.migrate, 'function');
});

test('check 收敛：无 active 行（含行根本不存在的新装库）→ true', async () => {
  const step = findMigration();

  // 库里没有这条技能（新装库走 seed，seed 已删掉 fs）⇒ 也必须算完成，否则永不收敛
  const noRow = fakeConn([]);
  assert.equal(await step.check(noRow), true);
  assert.equal(noRow.calls.length, 1);
  assert.match(noRow.calls[0], /FROM skills/i);
  assert.ok(noRow.calls[0].includes(FS_SKILL_ID), 'check 必须按 fs 技能 id 定位');
  assert.match(noRow.calls[0], /is_active\s*=\s*1/);

  // 已软下线的库：WHERE is_active = 1 查不到行 ⇒ 同样收敛
  const alreadyRetired = fakeConn([]);
  assert.equal(await step.check(alreadyRetired), true);
});

test('check 未收敛：仍有 is_active = 1 的 fs 行 → false', async () => {
  const step = findMigration();
  const active = fakeConn([{ 1: 1 }]);
  assert.equal(await step.check(active), false);
});

test('migrate 只软下线：is_active = 0 且按 fs 技能 id 精确锁定，不删行', async () => {
  const step = findMigration();
  const conn = fakeConn([]);

  await step.migrate(conn);

  const sql = conn.calls.join('\n');
  assert.match(sql, /UPDATE skills/i);
  assert.ok(sql.includes('is_active = 0'), '必须软下线而不是删除');
  assert.ok(sql.includes('disable_model_invocation = 1'));
  assert.ok(sql.includes(FS_SKILL_ID), '必须只影响 fs 技能这一行');
  assert.doesNotMatch(sql, /DELETE\s+FROM/i);
});

test('migrate 幂等：连调两次都不抛', async () => {
  const step = findMigration();
  const conn = fakeConn([]);

  await step.migrate(conn);
  await step.migrate(conn);

  assert.equal(conn.calls.length, 2);
});

test('退役守卫认识 skills/fs（路径是唯一标识，名字 fs 不算）', () => {
  assert.ok(retiredSkillSourcePaths.includes('skills/fs'));
  assert.equal(isRetiredSkill({ source_path: 'skills/fs' }), true);
  assert.equal(isRetiredSkill({ sourcePath: './skills/fs' }), true);
  assert.equal(isRetiredSkill({ source_path: 'Skills\\FS' }), true);

  // 名字 "fs" 太泛（例如自定义技能同名），所以刻意不进 RETIRED_SKILL_NAMES
  assert.equal(isRetiredSkill({ name: 'fs' }), false);

  // 不要顺手把别的技能一起带下线
  assert.equal(isRetiredSkill({ name: 'pdf', source_path: 'skills/pdf' }), false);
});
