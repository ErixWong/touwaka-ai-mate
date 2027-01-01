import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

process.env.DB_USER ??= "test";
process.env.DB_PASSWORD ??= "test";
process.env.DB_NAME ??= "test";

const { parseUpgradeOptions, runMigrationSteps, summarizeUpgradeOutcome } = await import(
  "../../scripts/upgrade-database.js"
);

const WRITE_STATEMENT = /^(?:ALTER|CREATE|UPDATE|INSERT|DROP)\b/i;

function fakeConnection() {
  const statements = [];
  return {
    statements,
    async execute(sql) {
      statements.push(sql.trim());
      return [[], []];
    },
  };
}

function fakeMigration(name, { checked, migrated } = {}) {
  // #1332-bg C：migrate 成功后 runMigrationSteps 会**重跑一次 check** 核实最终对象状态，
  // 所以这里把假步骤做成“真会收敛”的：首次 check 报待做，migrate 之后报已做过。
  // 否则一个永不收敛的假步骤按新规则必须进 failed（那正是 C 要拦的半成品）。
  let migratedDone = false;
  return {
    name,
    async check(connection) {
      checked?.push(name);
      await connection.execute("SELECT 1");
      return migratedDone; // migrate 前 false ⇒ 待执行；migrate 后 true ⇒ 已收敛
    },
    async migrate(connection) {
      migratedDone = true;
      migrated?.push(name);
      await connection.execute("ALTER TABLE sample ADD COLUMN value INT");
    },
  };
}

test("--dry-run checks pending migrations without executing writes", async () => {
  const connection = fakeConnection();
  const migrations = [fakeMigration("add test column")];
  const options = parseUpgradeOptions(["--dry-run"]);

  const results = await runMigrationSteps(connection, { ...options, migrations });

  assert.deepEqual(results.pending, ["add test column"]);
  assert.deepEqual(results.applied, []);
  assert.equal(
    connection.statements.some(statement => WRITE_STATEMENT.test(statement)),
    false,
    "dry-run must never execute a DDL/DML statement",
  );
});

test("--step matches one case-insensitive name substring and skips the other two", async () => {
  const checked = [];
  const migrated = [];
  const connection = fakeConnection();
  const migrations = [
    fakeMigration("first migration", { checked, migrated }),
    fakeMigration("Target migration", { checked, migrated }),
    fakeMigration("last migration", { checked, migrated }),
  ];
  const options = parseUpgradeOptions(["--step", "tArGeT"]);

  const results = await runMigrationSteps(connection, { ...options, migrations });

  // #1332-bg C 之后，被应用的步骤 check 会被查两次（migrate 前一次、migrate 后自检一次）。
  assert.deepEqual(checked, ["Target migration", "Target migration"]);
  assert.deepEqual(migrated, ["Target migration"]);
  assert.deepEqual(results.applied, ["Target migration"]);
  assert.deepEqual(results.skipped, ["first migration", "last migration"]);
});

test("--step with --dry-run checks only the match and neither writes nor applies", async () => {
  const checked = [];
  const migrated = [];
  const connection = fakeConnection();
  const migrations = [
    fakeMigration("first migration", { checked, migrated }),
    fakeMigration("Target migration", { checked, migrated }),
    fakeMigration("last migration", { checked, migrated }),
  ];
  const options = parseUpgradeOptions(["--step", "target", "--dry-run"]);

  const results = await runMigrationSteps(connection, { ...options, migrations });

  assert.deepEqual(checked, ["Target migration"]);
  assert.deepEqual(migrated, []);
  assert.deepEqual(results.pending, ["Target migration"]);
  assert.deepEqual(results.applied, []);
  assert.deepEqual(results.skipped, ["first migration", "last migration"]);
  assert.equal(
    connection.statements.some(statement => WRITE_STATEMENT.test(statement)),
    false,
    "combined dry-run must never execute a DDL/DML statement",
  );
});

// ==================== issue #1332：失败必须可见，且结果形状不变 ====================

/**
 * 三条假迁移不碰 connection（注入点自己决定要不要用），所以假 connection 只负责记账。
 */
function boomCheckMigration(name, message) {
  return {
    name,
    async check() {
      throw new Error(message);
    },
    async migrate() {},
  };
}

function boomMigrateMigration(name, message) {
  return {
    name,
    async check() {
      return false; // false ⇒ 待执行
    },
    async migrate() {
      throw new Error(message); // migrate 直接报错 ⇒ 进不了重跑 check 那一步
    },
  };
}

test("check 抛错与 migrate 抛错都进 failed，正常步骤照样进 applied（不连库）", async () => {
  const connection = fakeConnection();
  const migrations = [
    boomCheckMigration("step check explodes", "boom in check"),
    boomMigrateMigration("step migrate explodes", "boom in migrate"),
    fakeMigration("healthy step"),
  ];

  const results = await runMigrationSteps(connection, { dryRun: false, migrations });

  // 返回契约不得变：四个桶都必须在，失败只点名真的那两条。
  assert.deepEqual(Object.keys(results).sort(), ["applied", "failed", "pending", "skipped"]);
  assert.deepEqual(
    results.failed.map(({ name }) => name),
    ["step check explodes", "step migrate explodes"],
  );
  assert.deepEqual(
    results.failed.map(({ error }) => error),
    ["boom in check", "boom in migrate"],
    "failed 必须带上错误文本，否则调用方无法报出到底为何失败",
  );
  assert.deepEqual(results.applied, ["healthy step"]);
  assert.deepEqual(results.skipped, [], "失败不得污染 skipped");
  assert.deepEqual(results.pending, []);
});

test("summarizeUpgradeOutcome: 全成功 ⇒ ok，含失败 ⇒ ok=false 且 detail 同时含步骤名与错误", () => {
  const clean = { applied: ["a"], skipped: [], pending: [], failed: [] };
  const cleanOutcome = summarizeUpgradeOutcome(clean);
  assert.equal(cleanOutcome.ok, true);
  assert.equal(cleanOutcome.failedCount, 0);
  assert.equal(cleanOutcome.detail, "");

  const dirty = {
    applied: ["a"],
    skipped: ["s"],
    pending: [],
    failed: [
      { name: "step check explodes", error: "boom in check" },
      { name: "step migrate explodes", error: "boom in migrate" },
    ],
  };
  const dirtyOutcome = summarizeUpgradeOutcome(dirty);
  assert.equal(dirtyOutcome.ok, false);
  assert.equal(dirtyOutcome.failedCount, 2);
  for (const fragment of [
    "step check explodes",
    "boom in check",
    "step migrate explodes",
    "boom in migrate",
  ]) {
    assert.ok(
      dirtyOutcome.detail.includes(fragment),
      `detail must carry "${fragment}", got: ${dirtyOutcome.detail}`,
    );
  }
  assert.equal(dirtyOutcome.detail.split("\n").length, 2, "每个失败一行");
  // 纯函数：不得改写调用方的结果对象
  assert.equal(dirty.failed.length, 2);
  assert.deepEqual(dirty.applied, ["a"]);
});

test("静态守卫：server/index.js 的升级调用处必须引用 failed（issue #1332）", () => {
  const serverPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../server/index.js",
  );
  const lines = readFileSync(serverPath, "utf8").split(/\r?\n/);

  const start = lines.findIndex(line => line.includes("await upgrade("));
  assert.notEqual(start, -1, "server/index.js must keep calling upgrade()");
  const end = lines.findIndex(
    (line, index) => index > start && line.includes("Database schema is up to date"),
  );
  assert.notEqual(end, -1, "server/index.js upgrade call site looks unrecognisable");

  const callSite = lines.slice(start, end + 1).join("\n");
  assert.ok(
    /failed/.test(callSite),
    "the upgrade call site must look at the failed bucket, otherwise any step failure " +
      "is reported as 'Database upgraded successfully' again (issue #1332)",
  );
});

test("--dry-run 下 check() 抛错也进 failed，因而判定不 ok（issue #1332 评审项）", async () => {
  const results = await runMigrationSteps(fakeConnection(), {
    dryRun: true,
    migrations: [
      {
        name: 'dry-run check explodes',
        async check() {
          throw new Error('boom in dry-run check');
        },
        async migrate() {
          throw new Error('migrate must not run in dry-run');
        },
      },
    ],
  });

  assert.deepEqual(results.applied, [], "dry-run 不得记 applied");
  assert.deepEqual(results.pending, [], "check 抛错的步骤进不了 pending 清单");
  assert.deepEqual(
    results.failed.map(({ name, error }) => `${name}: ${error}`),
    ["dry-run check explodes: boom in dry-run check"],
    "dry-run 里 check 抛错必须留在 failed，否则 CLI 会以为无事发生",
  );
  assert.equal(
    summarizeUpgradeOutcome(results).ok,
    false,
    "dry-run 有失败也必须判为不 ok（原注释「dry-run 下 failed 恒为 0」不成立，已改）",
  );
});
