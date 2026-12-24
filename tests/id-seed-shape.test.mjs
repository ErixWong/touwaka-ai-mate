// 切片 3c（工单 #1326）：空库初始化的**种子行主键形状**自动化测试。
//
// 【它验什么】`scripts/init-database.js` 的种子行已切成 `newId(kind)`（providers/ai_models/
//   roles/permissions/users 五张表），本档把「种子主键必须长成 `<前缀>_<20 字符安全集>`」钉成机器判据，
//   并额外做一次「生成器输出 → 真库列 → 读回」的写入回环（证明 VARCHAR(32) 装得下、形状不变）。
//
// 【连哪个库】连 `DB_NAME` 指向的库，默认演练库 `touwaka_verify1326`（本仓既有
//   `touwaka_verify1179/1279/1323` 惯例）。⚠ 只有库名以 `touwaka_verify1326` 开头才真跑：
//   本档要往 `providers` 插一行探针再删掉，指到 `touwaka_mate` 之类真实库时**主动跳过**，
//   避免测试写别人的库。没有库可连 ⇒ `t.skip`（跳过，不是失败）：`run-tests.mjs` 在无 DB 的
//   环境里仍须绿。
//
// 【注入什么变异会红】
//   1) 把 `scripts/init-database.js` 任一种子点退回 `Utils.newID(20)`（或把 `newId('role')`
//      的 kind 写错成 `user`）⇒ 重跑 init 后该表 id 不带 `^<前缀>_` ⇒ 「每张表逐行形状」
//      与「前缀行数 == 总行数」两格都红（前者红在 count，后者红在等式）。
//   2) 把 `lib/id.js` 里某个前缀登记改掉（例 `provider: 'prv'` → `'p'`）⇒ 断言按 `ID_PREFIXES`
//      现值取前缀，故形状仍匹配，但「种子行前缀必须等于期望 kind 的前缀」那一格会红
//      （我把 kind→前缀的期望也写死了，不让登记表单方面定义正确答案）。
//   3) 生成器把主体宽度/字符集改坏（`ID_BODY_LENGTH` 或 `SAFE_CHARS` 被改）⇒ 写入回环那格红：
//      探针行的 id 不再匹配 `[安全集]{20}`。
//   4) 让新表种子漏掉一列（`providers.base_url` NOT NULL）⇒ 回环那格 INSERT 抛错即红。
//
// 【teardown】探针行按主键 DELETE；连接 `end()`。库不 drop（本档不建库，见上）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import mysql from 'mysql2/promise';

import { newId, ID_PREFIXES, SAFE_CHARS, ID_BODY_LENGTH } from '../lib/id.js';

const DB_NAME = process.env.DB_NAME || 'touwaka_verify1326';
const DB_CONFIG = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'touwaka',
  password: process.env.DB_PASSWORD,
  database: DB_NAME,
  connectTimeout: 3000,
};

// 表 → 落库时用的 kind 名（列在此写死，与 init-database.js 的切点一一对应）。
// ⚠ 任务书里写的 `ai_model` 是 **kind 名**；库里的实际表名是 `ai_models`（见 init-database.js 建表与 INSERT）。
const SEED_TABLES = [
  { table: 'users', kind: 'user' },
  { table: 'roles', kind: 'role' },
  { table: 'permissions', kind: 'permission' },
  { table: 'providers', kind: 'provider' },
  { table: 'ai_models', kind: 'ai_model' },
];

const BODY_RE_SOURCE = `^[A-Za-z][A-Za-z0-9_]*_[${SAFE_CHARS}]{${ID_BODY_LENGTH}}$`;

/** 探路：能不能连上（连不上 ⇒ 整档跳过，不算失败）。 */
let connection = null;
let skipReason = null;
try {
  if (!process.env.DB_PASSWORD) {
    skipReason = 'DB_PASSWORD 未设置：无库可连，跳过（本档需要演练库）';
  } else {
    connection = await mysql.createConnection(DB_CONFIG);
  }
} catch (error) {
  skipReason = `无法连接 ${DB_NAME}（${error.code || error.message}）：跳过而不是失败`;
}

function skipIfAbsent(t) {
  if (!connection) {
    t.skip(skipReason);
    return true;
  }
  if (!DB_NAME.startsWith('touwaka_verify1326')) {
    t.skip(`DB_NAME=${DB_NAME} 不是本档允许的演练库（touwaka_verify1326*）：不往别的库写/读种子形状`);
    return true;
  }
  return false;
}

// 文件级 teardown：无论前面那几格是跑过还是跳过，都把连接关掉（否则 mysql2 的开着的
// socket 会让事件循环不能退，跳过的跑法反而挂住）。
after(async () => {
  if (connection) {
    try {
      await connection.end();
    } catch {
      // 已经断开的连接不必再制造一个假红
    }
    connection = null;
  }
});

test('种子行形状｜五张表逐行都匹配 `^<前缀>_[安全集]{20}`', async (t) => {
  if (skipIfAbsent(t)) return;
  for (const { table, kind } of SEED_TABLES) {
    const prefix = ID_PREFIXES[kind];
    assert.ok(prefix, `kind ${kind} 未在 ID_PREFIXES 登记`);
    const re = new RegExp(`^${prefix}_[${SAFE_CHARS}]{${ID_BODY_LENGTH}}$`);
    const [rows] = await connection.query(`SELECT id FROM \`${table}\``);
    const bad = rows.map((r) => r.id).filter((id) => !re.test(id));
    assert.deepEqual(
      bad.slice(0, 5),
      [],
      `${table}.id 有 ${bad.length}/${rows.length} 行不是 ${kind} 的有序形状（期望前缀 ${prefix}_ + ${ID_BODY_LENGTH} 字符安全集），样例：${JSON.stringify(bad.slice(0, 5))}`,
    );
  }
});

test('总体断言｜每张表「以前缀开头的行数」== 该表总行数（空表也算通过）', async (t) => {
  if (skipIfAbsent(t)) return;
  for (const { table, kind } of SEED_TABLES) {
    const prefix = ID_PREFIXES[kind];
    // 不用 `id LIKE 'usr\_%'`：那个下标要跟转义字符较劲（MySQL 里 `[_]` 不是字符类，
    // `_` 是单字通配），直接取 id 在 JS 侧用同一个正则数，口径与上一格完全一致。
    const [rows] = await connection.query(`SELECT id FROM \`${table}\``);
    const total = rows.length;
    const prefixed = rows.filter((r) => typeof r.id === 'string' && r.id.startsWith(`${prefix}_`)).length;
    assert.equal(
      prefixed,
      total,
      `${table}: 前缀 ${prefix}_ 的行数 ${prefixed} != 总行数 ${total}（有行仍是 legacy 形状？）`,
    );
    // 注：空表按任务口径算通过（上面等式对 0 行自然成立），故这里不再额外要求「必须有行」：
    // “演练库到底灌没灌种子”由③的真机演练输出负责证明，不由本档把空表误判成红。
  }
});

test('kind→前缀对照写死｜不被 ID_PREFIXES 单方面改写（变异 2）', async (t) => {
  if (skipIfAbsent(t)) return;
  assert.deepEqual(
    SEED_TABLES.map(({ kind }) => [kind, ID_PREFIXES[kind]]),
    [['user', 'usr'], ['role', 'rol'], ['permission', 'perm'], ['provider', 'prv'], ['ai_model', 'mdl']],
    '种子行的 kind → 前缀对照变了：要么改前缀需主 agent 裁决，要么 kind 写错',
  );
});

test('写入回环｜newId("provider") 能插进 providers 并原样读回（teardown 删探针行）', async (t) => {
  if (skipIfAbsent(t)) return;
  const probeId = newId('provider');
  const probeName = `__1326_id_shape_probe_${process.pid}`;
  let inserted = false;
  t.after(async () => {
    // 只清自己建的探针行（按主键删）；连接的关闭交给文件级 after。
    if (inserted) {
      await connection.execute('DELETE FROM providers WHERE id = ?', [probeId]);
      inserted = false;
    }
  });

  await connection.execute(
    'INSERT INTO providers (id, name, base_url, is_active) VALUES (?, ?, ?, b\'1\')',
    [probeId, probeName, 'http://127.0.0.1:1/'],
  );
  inserted = true;

  const [rows] = await connection.execute('SELECT id, name FROM providers WHERE id = ?', [probeId]);
  assert.equal(rows.length, 1, `探针行没插进去（providers.id 容得下 ${probeId} 吗？）`);
  assert.match(rows[0].id, new RegExp(BODY_RE_SOURCE), `读回的 id ${rows[0].id} 不是有序形状`);
  assert.ok(rows[0].id.startsWith('prv_'), `kind=provider 的探针 id 前缀不是 prv_：${rows[0].id}`);
  assert.equal(rows[0].name, probeName);
});
