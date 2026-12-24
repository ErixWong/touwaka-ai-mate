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
//   3) 生成器把主体宽度/字符集改坏（`ID_BODY_LENGTH` 或 `SAFE_CHARS` 被改）⇒ 「静态对照」格当场红
//      （它把 `lib/id.js` 导出的 SAFE_CHARS/ID_BODY_LENGTH 拼成正则字符串，与**写死的字面正则**比对），
//      连库可用时「写入回环」那格也红（探针 id 不再匹配 `[安全集]{20}`）。
//   4) 让新表种子漏掉一列（`providers.base_url` NOT NULL）⇒ 回环那格 INSERT 抛错即红。
//
// 【⚠ 使用限制（跑本档前必读，切片 4）】本档只有当 `DB_NAME` 指向**演练库**时才是闸：
//   `DB_NAME` 若指向日常库 `touwaka_mate`，则连库那几格（五表形状/写入回环）**全 skip 且 exit 0**，
//   看上去绿、实际什么都没验。⇒ 跑它必须显式 `DB_NAME=touwaka_verify1326`。
//   （切片 4 把「静态对照」格拆成**不碰库的静态格**：它在这种跑法下仍必须 **PASS** 而不是 skip；
//   「exit 0 但连库格全 skip」这个坑本身仍然存在，故本段写在文件头而不是靠人记。）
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

// 写死的 kind → 前缀对照（切片 4 拆出的静态格专用）。**故意不从 ID_PREFIXES 推**：
// 若答案取 `lib/id.js` 现值，该档就永远说不出前缀错了 ⇒ 正确性由被测方单方面定义。
const SEED_KIND_PREFIXES = [
  { kind: 'user', expectedPrefix: 'usr' },
  { kind: 'role', expectedPrefix: 'rol' },
  { kind: 'permission', expectedPrefix: 'perm' },
  { kind: 'provider', expectedPrefix: 'prv' },
  { kind: 'ai_model', expectedPrefix: 'mdl' },
];

// 由 `lib/id.js` **导出值**拼出的形状正则（静态对照格里与下面写死的字面正则比对）。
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

// 【已删的一格（切片 4）】原「以前缀开头的行数 == 该表总行数」：只比 `startsWith(prefix_)`，
//   不查主体形状 ⇒ 是上面「逐行都匹配 `^<前缀>_[安全集]{20}`」的**弱化子集**（后者红它必红，反之不然），
//   同一件事计两次功 ⇒ 审计后删掉，不拿它当独立覆盖。

// 测试自己写死的答案（不取 `lib/id.js` 现值）：安全集 31 字符（字母表去掉易混的 i/l/o，与库里
// `ID_BASE === 31` 同值）+ 主体 20 字符。
const EXPECTED_BODY_RE_SOURCE = '^[A-Za-z][A-Za-z0-9_]*_[23456789abcdefghjkmnpqrstuvwxyz]{20}$';

test('静态对照｜kind→前缀 写死不被 ID_PREFIXES 单方面改写，形状正则由 lib/id.js 导出的字符集/宽度拼出后比对', () => {
  // 本格**不碰数据库**（sync、不 skip、不 require DB）：无论 `DB_NAME` 指向哪里都必须真跑。
  // 注入什么变异会红：
  //   1) 改 `lib/id.js` 的某个前缀（例 `provider: 'prv'` → `'p'`）⇒ 对账里该 kind 两边对不上 ⇒ 红；
  //   2) 改 SAFE_CHARS / ID_BODY_LENGTH ⇒ 由它们拼出的正则 ≠ 写死的字面正则 ⇒ 红
  //      （比对两边来源不同，不是常量等于常量）。
  for (const { kind, expectedPrefix } of SEED_KIND_PREFIXES) {
    assert.equal(
      ID_PREFIXES[kind],
      expectedPrefix,
      `kind ${kind} 的前缀变了：lib/id.js 现值 ${ID_PREFIXES[kind]} vs 测试写死 ${expectedPrefix}（改前缀需主 agent 裁决，或 kind 写错）`,
    );
  }
  assert.equal(
    BODY_RE_SOURCE,
    EXPECTED_BODY_RE_SOURCE,
    '形状正则与写死的字面期望不再同一：lib/id.js 的 SAFE_CHARS/ID_BODY_LENGTH 漂了 ⇒ 与存量 id 从此对不上账',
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
