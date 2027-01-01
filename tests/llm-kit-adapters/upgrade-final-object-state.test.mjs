/**
 * issue #1332 第 3 步：「DROP 过 / 重建过约束」的迁移步骤必须核实**最终对象状态**（连库行为测试）。
 *
 * 钉的是三件事，全部通过 **MIGRATIONS.find(...) 拿到的步骤对象**直接调 check / migrate 来验
 * （本仓已两次被「helper 单测绿但编排错」骗过，故不测 helper，测步骤本身）：
 *   T1 `app_invoice_mgr_rows table (incremental)`：旧唯一索引 uk_invoice_number 与新的
 *      uk_user_invoice_number 共存 ⇒ check 必须 false；migrate 必须清掉旧的、留下新的，且可重跑。
 *   T2 同一步骤：新唯一索引 ADD 因存量重复建不成时必须**抛**（不许被 try/catch 吞成 ⚠ 日志）。
 *   T3 `app_standard unique index to document+revision`：旧 uk_app_standard_document 共存
 *      ⇒ check false；migrate 清旧留新。
 *   T4 `rebind doc_content_units.version_id foreign key to document_revisions`：具名索引
 *      idx_doc_content_units_version_id 缺失 ⇒ check false；migrate 补回索引且**不重复**建外键。
 *   T5 同 ① 步骤：旧唯一索引被探针子表的外键需要 ⇒ DROP INDEX 撞 MariaDB errno 1553 ⇒
 *      step.migrate 必须 rejects(/needed in a foreign key constraint/i)，不许被吞成成功。
 *   T6 同 ③ 步骤：doc_content_units.version_id 上**两条外键共存** ⇒ check false；migrate 后恰好一条。
 *   另加**无库也跑**的桩测 S1/S2/S3：用假 connection 按 SQL 文本派活，把三个 check 的多态
 *   （旧对象在 ⇒ false / 齐备 ⇒ true / 表不在 ⇒ … / 两条外键 ⇒ false / 具名索引缺 ⇒ false）
 *   逐个钉住——判据是「把 check 的返回条件改坏就必须红」（#1335 评审必修 3：替换掉原先那两条
 *   「源码里还有没有旧对象字面量」的弱静态守卫，它们把 check 改坏也照样绿）。
 *
 * 用例顺序有讲究：T5 必须排在 T2 **之前**（T2 故意留下重复存量、收尾才清，那时旧唯一索引根本加不上）。
 *
 * 门控：只有 `DB_NAME=touwaka_verify1332` 且**原始 env 里有** `DB_PASSWORD` 才真跑；否则**整档 skip
 * 且 exit 0**（写法沿用 tests/llm-kit-adapters/upgrade-fk-selfheal.test.mjs）。写操作只发生在演练库。
 *
 * 跑法：
 *   node --test tests/llm-kit-adapters/upgrade-final-object-state.test.mjs               # 桩测真跑，连库档整档 skip
 *   DB_NAME=touwaka_verify1332 node --test tests/llm-kit-adapters/upgrade-final-object-state.test.mjs
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';

// #1335 评审必修 2：门控必须在写占位值**之前**看完原始 env。下面给 upgrade-database.js 的
// DB_CONFIG 塞占位值时 `process.env.DB_PASSWORD` 会被写成 'static-no-db'，若在那之后才判 live
// 就永远为真 ⇒ 库名对但没密码的 CI 会去连库（Access denied）而不是整档 skip。
const RAW_DB_PASSWORD = process.env.DB_PASSWORD;

// 本文件的桩测一条 SQL 都不发，但 upgrade-database.js 在**模块加载时**就读 DB_CONFIG，
// 故无库 CI 也要先塞占位值（与 id-column-width-baseline.test.mjs 同一手法）。
process.env.DB_USER ??= 'static-no-db';
process.env.DB_PASSWORD ??= 'static-no-db';
process.env.DB_NAME ??= 'static-no-db';

const { MIGRATIONS } = await import('../../scripts/upgrade-database.js');

const DB_NAME = process.env.DB_NAME;
// live 一律看**原始** env（见上方注释）：占位值不算密码。
const live = DB_NAME === 'touwaka_verify1332' && !!RAW_DB_PASSWORD;

let connection = null;
if (live) {
  connection = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: +(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: DB_NAME,
  });
}

/**
 * 现场恢复清单：用例在改动演练库之前先把自己的恢复动作 push 进来。
 * 收尾**只允许一个 after**（实测 node:test 顶层 after 按注册顺序执行、不是 LIFO）：
 * 先恢复现场 → 恢复失败一律 console.warn 打出来 → 最后才 end()。
 */
const restorers = [];
after(async () => {
  for (const restore of restorers) {
    try {
      await restore();
    } catch (err) {
      console.warn(`⚠ 演练库现场恢复失败（请手工核对 ${DB_NAME}）：${err.message}`);
    }
  }
  if (connection) await connection.end();
});

function gate(t) {
  if (!live) t.skip('只在 DB_NAME=touwaka_verify1332 且有 DB_PASSWORD 时真跑（无库时整档 skip）');
  return live;
}

function findStep(name) {
  const step = MIGRATIONS.find((m) => m.name === name);
  assert.ok(step, `MIGRATIONS 里找不到步骤：${name}`);
  return step;
}

async function hasIndex(table, index) {
  const [rows] = await connection.execute(
    `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
    [table, index],
  );
  return rows.length > 0;
}

async function tableExists(table) {
  const [rows] = await connection.execute(
    `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table],
  );
  return rows.length > 0;
}

/** 某子列上的外键（按关系，不按约束名）：用于「恰好一条、且指向目标父表」的断言。 */
async function fksOnColumn(table, column) {
  const [rows] = await connection.execute(
    `SELECT CONSTRAINT_NAME, REFERENCED_TABLE_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
        AND REFERENCED_TABLE_NAME IS NOT NULL`,
    [table, column],
  );
  return rows;
}

const STEP_INVOICE = 'app_invoice_mgr_rows table (incremental)';
const STEP_STANDARD = 'app_standard unique index to document+revision';
const STEP_REBIND = 'rebind doc_content_units.version_id foreign key to document_revisions';

test('T1 ①旧唯一索引与新唯一索引共存：check 必须判未完成，migrate 清旧留新且可重跑', async (t) => {
  if (!gate(t)) return;
  const step = findStep(STEP_INVOICE);

  assert.equal(
    await hasIndex('app_invoice_mgr_rows', 'uk_invoice_number'),
    false,
    '演练库应先已收敛（旧唯一索引不在）',
  );
  assert.ok(
    await hasIndex('app_invoice_mgr_rows', 'uk_user_invoice_number'),
    '演练库应有新唯一索引 uk_user_invoice_number',
  );
  assert.equal(await step.check(connection), true, '前置：①步骤 check 应为 true');

  try {
    await connection.execute('ALTER TABLE app_invoice_mgr_rows ADD UNIQUE KEY uk_invoice_number (invoice_number)');
  } catch (err) {
    // 只有「存量发票号重复 ⇒ 旧唯一索引造不出来」这种现场原因才降级为 skip；
    // 其余错误（连不上/权限/表不在/语法…）必须抛 ⇒ 用例红（#1335 评审必修 2）。
    if (err.errno !== 1062 && !/Duplicate entry/i.test(err.message)) throw err;
    return t.skip(`存量发票号有重复，加不回旧唯一索引：${err.message}`);
  }
  restorers.push(async () => {
    if (await hasIndex('app_invoice_mgr_rows', 'uk_invoice_number')) {
      await connection.execute('ALTER TABLE app_invoice_mgr_rows DROP INDEX uk_invoice_number');
    }
  });

  assert.equal(
    await step.check(connection),
    false,
    '旧唯一索引 uk_invoice_number 与 uk_user_invoice_number 共存时 check 必须 false（工单 A）',
  );

  await step.migrate(connection);

  assert.equal(await hasIndex('app_invoice_mgr_rows', 'uk_invoice_number'), false, 'migrate 必须真正 DROP 旧唯一索引');
  assert.ok(await hasIndex('app_invoice_mgr_rows', 'uk_user_invoice_number'), 'migrate 不许把新唯一索引一起弄丢');
  assert.equal(await step.check(connection), true, '对象状态到位后 check 必须回 true');

  await step.migrate(connection); // 幂等：收敛后再 migrate 一次不许报错
  assert.equal(await step.check(connection), true, '二次 migrate 后 check 仍为 true');
});

// ⚠ 必须排在 T2 之前：T2 故意往本表插重复发票号、收尾才清，那时 uk_invoice_number 根本加不上。
test('T5 ①旧唯一索引被外键需要（MariaDB errno 1553）：migrate 必须抛，不许被吞成成功', async (t) => {
  if (!gate(t)) return;
  const step = findStep(STEP_INVOICE);

  assert.equal(await hasIndex('app_invoice_mgr_rows', 'uk_invoice_number'), false, '前置：演练库应已收敛（旧唯一索引不在）');
  try {
    await connection.execute('ALTER TABLE app_invoice_mgr_rows ADD UNIQUE KEY uk_invoice_number (invoice_number)');
  } catch (err) {
    if (err.errno !== 1062 && !/Duplicate entry/i.test(err.message)) throw err;
    return t.skip(`存量发票号有重复，造不出旧唯一索引：${err.message}`);
  }
  // 探针子表的外键引用 app_invoice_mgr_rows(invoice_number) ⇒ 该列上的索引被外键需要，
  // migrate 的 `DROP INDEX uk_invoice_number` 必然撞 errno 1553（工单 C/T5 指定的现场）。
  // 现场必须在本用例内清干净（finally）：T5 的 migrate 抱错退出 ⇒ 旧唯一索引不会被它自己
  // 的 DROP 搞掉，若只靠文件级 restorers，紧随其后的 T2 插探针行会直接撞
  // `Duplicate entry ... for key 'uk_invoice_number'`。
  const cleanUp = async () => {
    await connection.execute('DROP TABLE IF EXISTS p1332_fk_child_probe');
    if (await hasIndex('app_invoice_mgr_rows', 'uk_invoice_number')) {
      await connection.execute('ALTER TABLE app_invoice_mgr_rows DROP INDEX uk_invoice_number');
    }
  };
  restorers.push(cleanUp); // 双保险：中途意外抛错时收尾仍会清
  await connection.execute(`
    CREATE TABLE p1332_fk_child_probe (
      id VARCHAR(32) PRIMARY KEY,
      invoice_ref VARCHAR(20),
      KEY idx_p1332_invoice_ref (invoice_ref),
      CONSTRAINT fk_p1332_child_invoice FOREIGN KEY (invoice_ref) REFERENCES app_invoice_mgr_rows(invoice_number)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  try {
    await assert.rejects(
      () => step.migrate(connection),
      /needed in a foreign key constraint/i,
      '旧唯一索引被外键需要时 migrate 必须抛出（进步骤 failed），不能只打 ⚠ 日志判成功',
    );
  } finally {
    await cleanUp();
  }
});

test('T2 ①新唯一索引 ADD 建不成必须抛（存量重复不许被吞成 ⚠ 日志）', async (t) => {
  if (!gate(t)) return;
  const step = findStep(STEP_INVOICE);
  assert.ok(await hasIndex('app_invoice_mgr_rows', 'uk_user_invoice_number'), '前置：演练库应有新唯一索引');

  const rowA = `p1332a${Date.now()}`;
  const rowB = `p1332b${Date.now()}`;
  const dupInvoice = `d${Date.now()}`;

  await connection.execute('ALTER TABLE app_invoice_mgr_rows DROP INDEX uk_user_invoice_number');
  // row_id 是指向 app_invoice_mgr_records(id) 的外键列，探针行没有父行 ⇒ 本会话临时关掉 FK 检查
  await connection.execute('SET FOREIGN_KEY_CHECKS = 0');
  restorers.push(async () => {
    await connection.execute(
      `DELETE FROM app_invoice_mgr_rows WHERE row_id IN ('${rowA}', '${rowB}')`,
    );
    await connection.execute('SET FOREIGN_KEY_CHECKS = 1');
    if (!(await hasIndex('app_invoice_mgr_rows', 'uk_user_invoice_number'))) {
      await connection.execute(
        'ALTER TABLE app_invoice_mgr_rows ADD UNIQUE KEY uk_user_invoice_number (user_id, invoice_number)',
      );
    }
  });

  await connection.execute(
    `INSERT INTO app_invoice_mgr_rows (row_id, user_id, invoice_number) VALUES
      ('${rowA}', 'p1332user', '${dupInvoice}'), ('${rowB}', 'p1332user', '${dupInvoice}')`,
  );

  await assert.rejects(
    () => step.migrate(connection),
    'user_id + invoice_number 重复时新唯一索引必须建不成并抛出（进 failed），不能只打 ⚠ 日志',
  );
});

test('T3 ②旧唯一索引共存：check 必须判未完成，migrate 清旧留新', async (t) => {
  if (!gate(t)) return;
  const step = findStep(STEP_STANDARD);

  assert.equal(await tableExists('app_standard'), true, '演练库应有 app_standard 表');
  assert.equal(await hasIndex('app_standard', 'uk_app_standard_document'), false, '演练库应先已收敛');
  assert.ok(await hasIndex('app_standard', 'uk_app_standard_document_revision'), '前置：应有新联合唯一索引');
  assert.equal(await step.check(connection), true, '前置：②步骤 check 应为 true');

  try {
    await connection.execute('ALTER TABLE app_standard ADD UNIQUE KEY uk_app_standard_document (document_id)');
  } catch (err) {
    // 同上（#1335 评审必修 2）：只有存量 document_id 重复这种现场原因才 skip，其他错误必须抛。
    if (err.errno !== 1062 && !/Duplicate entry/i.test(err.message)) throw err;
    return t.skip(`已有同 document_id 的多行，加不回旧唯一索引：${err.message}`);
  }
  restorers.push(async () => {
    if (await hasIndex('app_standard', 'uk_app_standard_document')) {
      await connection.execute('ALTER TABLE app_standard DROP INDEX uk_app_standard_document');
    }
  });

  assert.equal(
    await step.check(connection),
    false,
    '旧 uk_app_standard_document 还在时 check 必须 false（工单 B）',
  );

  await step.migrate(connection);

  assert.equal(await hasIndex('app_standard', 'uk_app_standard_document'), false, 'migrate 必须 DROP 掉旧唯一索引（errno 1553 不许被 safeExecute 吞）');
  assert.ok(await hasIndex('app_standard', 'uk_app_standard_document_revision'), '新联合唯一索引必须仍在');
  assert.equal(await step.check(connection), true, '对象状态到位后 check 必须回 true');

  await step.migrate(connection); // 幂等
  assert.equal(await step.check(connection), true);
});

test('T4 ③具名索引缺失：check 必须判未完成，migrate 补回索引且不重复建外键', async (t) => {
  if (!gate(t)) return;
  const step = findStep(STEP_REBIND);

  assert.equal(await tableExists('document_revisions'), true, '演练库应有 document_revisions 表');
  const createdHere = !(await tableExists('doc_content_units'));
  if (createdHere) {
    // 演练库没有 doc_content_units ⇒ 现场建一张最小表（工单 E/T4 指定形状）
    await connection.execute(`
      CREATE TABLE doc_content_units (
        id VARCHAR(32) PRIMARY KEY,
        version_id VARCHAR(32),
        KEY idx_doc_content_units_version_id (version_id),
        CONSTRAINT fk_doc_content_units_revision FOREIGN KEY (version_id) REFERENCES document_revisions(id) ON DELETE CASCADE
      ) ENGINE=InnoDB
    `);
  }
  restorers.push(async () => {
    if (createdHere) await connection.execute('DROP TABLE IF EXISTS doc_content_units');
  });

  if (!(await hasIndex('doc_content_units', 'idx_doc_content_units_version_id'))) {
    return t.skip('演练库的 doc_content_units 缺具名索引，现场非收敛态，无法做本用例');
  }
  assert.equal(await step.check(connection), true, '前置：具名索引 + 目标外键都在 ⇒ check true');

  try {
    await connection.execute('ALTER TABLE doc_content_units DROP INDEX idx_doc_content_units_version_id');
  } catch (err) {
    // MariaDB 1553：该索引正被外键需要，删不掉 ⇒ 先摘外键再删索引再把外键放回同一关系，
    // 造出「外键在、具名索引不在」的现场（与工单要钉的态一致）。
    if (!/foreign key/i.test(err.message)) throw err;
    const [before] = await fksOnColumn('doc_content_units', 'version_id');
    for (const row of before) {
      await connection.execute(`ALTER TABLE doc_content_units DROP FOREIGN KEY ${row.CONSTRAINT_NAME}`);
    }
    await connection.execute('ALTER TABLE doc_content_units DROP INDEX idx_doc_content_units_version_id');
    await connection.execute(
      'ALTER TABLE doc_content_units ADD CONSTRAINT fk_doc_content_units_revision FOREIGN KEY (version_id) REFERENCES document_revisions(id) ON DELETE CASCADE',
    );
  }

  assert.equal(await hasIndex('doc_content_units', 'idx_doc_content_units_version_id'), false, '现场：具名索引已不在');
  assert.equal(
    await step.check(connection),
    false,
    '具名索引 idx_doc_content_units_version_id 缺失时 check 必须 false（工单 C）',
  );

  await step.migrate(connection);

  assert.ok(await hasIndex('doc_content_units', 'idx_doc_content_units_version_id'), 'migrate 必须补回具名索引');
  const fks = await fksOnColumn('doc_content_units', 'version_id');
  assert.equal(fks.length, 1, `version_id 上的外键必须恰好一条，实为 ${fks.length} 条（不许重复建）`);
  assert.equal(fks[0].REFERENCED_TABLE_NAME, 'document_revisions', '外键必须指向 document_revisions');
  assert.equal(await step.check(connection), true, '对象状态到位后 check 必须回 true');

  await step.migrate(connection); // 幂等：再跑一次仍不许多出第二条外键
  assert.equal((await fksOnColumn('doc_content_units', 'version_id')).length, 1, '二次 migrate 后外键仍须恰好一条');
  assert.equal(await step.check(connection), true);
});

test('T6 ③version_id 上两条外键共存：check 必须 false，migrate 后恰好一条且指向 document_revisions', async (t) => {
  if (!gate(t)) return;
  const step = findStep(STEP_REBIND);

  if (!(await tableExists('doc_content_units'))) {
    return t.skip('演练库没有 doc_content_units（应由 T4 现场建表），无法做本用例');
  }
  const before = await fksOnColumn('doc_content_units', 'version_id');
  if (before.length !== 1 || before[0].REFERENCED_TABLE_NAME !== 'document_revisions') {
    return t.skip(`前置不满足：version_id 上现有 ${before.length} 条外键，非收敛态`);
  }
  if (!(await hasIndex('doc_content_units', 'idx_doc_content_units_version_id'))) {
    return t.skip('前置不满足：具名索引 idx_doc_content_units_version_id 不在，非收敛态');
  }

  await connection.execute('CREATE TABLE p1332_probe_parent (id VARCHAR(32) PRIMARY KEY) ENGINE=InnoDB');
  // 同样在本用例内清现场（restorers 只当双保险），避免污染后续用例。
  const cleanUpT6 = async () => {
    for (const row of await fksOnColumn('doc_content_units', 'version_id')) {
      if (row.CONSTRAINT_NAME === 'fk_p1332_probe_parent') {
        await connection.execute(`ALTER TABLE doc_content_units DROP FOREIGN KEY ${row.CONSTRAINT_NAME}`);
      }
    }
    await connection.execute('DROP TABLE IF EXISTS p1332_probe_parent');
  };
  restorers.push(cleanUpT6);
  try {
    await connection.execute(
      'ALTER TABLE doc_content_units ADD CONSTRAINT fk_p1332_probe_parent FOREIGN KEY (version_id) REFERENCES p1332_probe_parent(id)',
    );
  } catch (err) {
    // 1452：存量 version_id 在新父表里找不到对应行 ⇒ 造不出共存现场（只有这种现场原因 skip）。
    await cleanUpT6();
    if (err.errno !== 1452 && !/foreign key/i.test(err.message)) throw err;
    return t.skip(`造不出两条外键共存的现场：${err.message}`);
  }

  try {
    assert.equal(
      (await fksOnColumn('doc_content_units', 'version_id')).length,
      2,
      '现场：version_id 上应有两条共存外键（目标关系 + 探针父表）',
    );
    assert.equal(await step.check(connection), false, '同列两条外键共存不算做完（工单 C）');

    await step.migrate(connection);

    const after = await fksOnColumn('doc_content_units', 'version_id');
    assert.equal(after.length, 1, `migrate 后必须恰好一条外键，实为 ${after.length} 条`);
    assert.equal(after[0].REFERENCED_TABLE_NAME, 'document_revisions', '留下的那条必须指向 document_revisions');
    assert.equal(await step.check(connection), true, '对象状态到位后 check 必须回 true');
  } finally {
    await cleanUpT6();
  }
});

// ==================== 无库也跑的桩测（CI 必跑，#1335 评审必修 3） ====================
/**
 * 假 connection：按 SQL 文本派活，返回假 information_schema 行 ⇒ **不连库**也能把三个 check 的
 * 判定分支逐个钉住。返回形状与 mysql2 一致（`const [rows] = await conn.execute(...)`）；
 * 收到不认识的 SQL 直接抛，防止以后有人往 check 里塞新查询而把桩测测成哑巴。
 *
 * state：`{ tables: ['t'], columns: ['t.c'], indexes: ['t.i'], versionFks: [{REFERENCED_TABLE_NAME,CONSTRAINT_NAME}] }`
 */
function makeStubConnection(state = {}) {
  const tables = new Set(state.tables || []);
  const columns = new Set(state.columns || []);
  const indexes = new Set(state.indexes || []);
  const seen = [];
  return {
    seen,
    async execute(sql, params = []) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      seen.push(text);
      if (/INFORMATION_SCHEMA\.TABLES/i.test(text)) {
        const table = params[1];
        return [tables.has(table) ? [{ TABLE_NAME: table }] : []];
      }
      if (/INFORMATION_SCHEMA\.COLUMNS/i.test(text)) {
        const [table, column] = params.slice(1);
        return [columns.has(`${table}.${column}`) ? [{ COLUMN_NAME: column }] : []];
      }
      if (/INFORMATION_SCHEMA\.STATISTICS/i.test(text)) {
        const [table, index] = params.slice(1);
        return [indexes.has(`${table}.${index}`) ? [{ INDEX_NAME: index }] : []];
      }
      if (/INFORMATION_SCHEMA\.KEY_COLUMN_USAGE/i.test(text)) {
        return [state.versionFks || []];
      }
      throw new Error(`桩 connection 收到未预期的 SQL：${text}`);
    },
  };
}

test('S1 ①步骤 check 桩测：旧唯一索引共存⇒false / 齐备⇒true / 表不在⇒false / 缺 user_id 列⇒false / 缺新唯一索引⇒false', async () => {
  const step = findStep(STEP_INVOICE);
  const ready = {
    tables: ['app_invoice_mgr_rows'],
    columns: ['app_invoice_mgr_rows.user_id'],
    indexes: ['app_invoice_mgr_rows.uk_user_invoice_number'],
  };
  const withOld = { ...ready, indexes: [...ready.indexes, 'app_invoice_mgr_rows.uk_invoice_number'] };

  assert.equal(
    await step.check(makeStubConnection(withOld)),
    false,
    '旧唯一索引 uk_invoice_number 与新索引共存时 check 必须 false（DROP 过旧对象 ⇒ 必须核实最终状态）',
  );
  assert.equal(await step.check(makeStubConnection(ready)), true, '列 + 新唯一索引齐备且旧索引不在 ⇒ true');
  assert.equal(
    await step.check(makeStubConnection({ ...ready, tables: [] })),
    false,
    '表还没建 ⇒ 该步骤要建表，必须判未完成（false）',
  );
  assert.equal(await step.check(makeStubConnection({ ...ready, columns: [] })), false, 'user_id 列不在 ⇒ false');
  assert.equal(
    await step.check(makeStubConnection({ ...ready, indexes: [] })),
    false,
    '新唯一索引 uk_user_invoice_number 不在 ⇒ false',
  );
});

test('S2 ②步骤 check 桩测：旧唯一索引共存⇒false / 齐备⇒true / 表不在⇒true / 新联合唯一索引缺⇒false', async () => {
  const step = findStep(STEP_STANDARD);
  const ready = { tables: ['app_standard'], indexes: ['app_standard.uk_app_standard_document_revision'] };

  assert.equal(
    await step.check(makeStubConnection({ ...ready, indexes: [...ready.indexes, 'app_standard.uk_app_standard_document'] })),
    false,
    '旧 uk_app_standard_document 还在 ⇒ false（共存期间存量仍按旧的单列唯一约束去重）',
  );
  assert.equal(await step.check(makeStubConnection(ready)), true, '新联合唯一索引在且旧索引不在 ⇒ true');
  assert.equal(
    await step.check(makeStubConnection({ tables: [], indexes: ready.indexes })),
    true,
    'app_standard 表不在 ⇒ migrate 本无活可干 ⇒ 判已做过（true），否则每次启动都刷一条修不好的 failed',
  );
  assert.equal(
    await step.check(makeStubConnection({ tables: ready.tables, indexes: [] })),
    false,
    '新联合唯一索引 uk_app_standard_document_revision 不在 ⇒ false',
  );
});

test('S3 ③步骤 check 桩测：两条外键共存⇒false / 一条没有⇒false / 指向别表⇒false / 具名索引缺⇒false / 齐备⇒true / 两端表缺⇒true', async () => {
  const step = findStep(STEP_REBIND);
  const toRevisions = [{ REFERENCED_TABLE_NAME: 'document_revisions', CONSTRAINT_NAME: 'fk_doc_content_units_revision' }];
  const ready = {
    tables: ['doc_content_units', 'document_revisions'],
    versionFks: toRevisions,
    indexes: ['doc_content_units.idx_doc_content_units_version_id'],
  };

  assert.equal(
    await step.check(makeStubConnection({
      ...ready,
      versionFks: [...toRevisions, { REFERENCED_TABLE_NAME: 'p1332_probe_parent', CONSTRAINT_NAME: 'fk_p1332_probe_parent' }],
    })),
    false,
    '同一列上两条外键共存不算做完 ⇒ false',
  );
  assert.equal(await step.check(makeStubConnection({ ...ready, versionFks: [] })), false, '目标外键一条都没有 ⇒ false');
  assert.equal(
    await step.check(makeStubConnection({ ...ready, versionFks: [{ REFERENCED_TABLE_NAME: 'document_versions', CONSTRAINT_NAME: 'fk_legacy' }] })),
    false,
    '外键指向的不是 document_revisions ⇒ false',
  );
  assert.equal(
    await step.check(makeStubConnection({ ...ready, indexes: [] })),
    false,
    '具名索引 idx_doc_content_units_version_id 缺 ⇒ false（migrate 会建的对象必须被核实存在）',
  );
  assert.equal(await step.check(makeStubConnection(ready)), true, '恰好一条且指向 document_revisions、具名索引在 ⇒ true');
  assert.equal(await step.check(makeStubConnection({ ...ready, tables: ['document_revisions'] })), true, 'doc_content_units 不在 ⇒ 无活可干 ⇒ true');
  assert.equal(await step.check(makeStubConnection({ ...ready, tables: ['doc_content_units'] })), true, 'document_revisions 不在 ⇒ 无活可干 ⇒ true');
});
