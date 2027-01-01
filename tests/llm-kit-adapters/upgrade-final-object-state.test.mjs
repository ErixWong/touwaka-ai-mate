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
 *   另加一条**无库也跑**的静态守卫：三个步骤名附近必须仍出现旧对象字面量与 hasIndex 否定式
 *   （防以后有人把「要求旧对象不在」删掉）。
 *
 * 门控：只有 `DB_NAME=touwaka_verify1332` 且有 `DB_PASSWORD` 才真跑；否则**整档 skip 且 exit 0**
 * （写法沿用 tests/llm-kit-adapters/upgrade-fk-selfheal.test.mjs）。写操作只发生在演练库。
 *
 * 跑法：
 *   node --test tests/llm-kit-adapters/upgrade-final-object-state.test.mjs               # 静态守卫真跑，其余整档 skip
 *   DB_NAME=touwaka_verify1332 node --test tests/llm-kit-adapters/upgrade-final-object-state.test.mjs
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';

// 本文件的静态守卫一条 SQL 都不发，但 upgrade-database.js 在**模块加载时**就读 DB_CONFIG，
// 故无库 CI 也要先塞占位值（与 id-column-width-baseline.test.mjs 同一手法）。
process.env.DB_USER ??= 'static-no-db';
process.env.DB_PASSWORD ??= 'static-no-db';
process.env.DB_NAME ??= 'static-no-db';

const REPO_SOURCE = readFileSync(
  new URL('../../scripts/upgrade-database.js', import.meta.url),
  'utf-8',
);
const { MIGRATIONS } = await import('../../scripts/upgrade-database.js');

const DB_NAME = process.env.DB_NAME;
const live = DB_NAME === 'touwaka_verify1332' && !!process.env.DB_PASSWORD;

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

// ==================== 无库也跑的静态守卫 ====================
const STEP_WINDOW_GUARDS = [
  { name: STEP_INVOICE, legacyLiteral: 'uk_invoice_number' },
  { name: STEP_STANDARD, legacyLiteral: 'uk_app_standard_document' },
  { name: STEP_REBIND, legacyLiteral: 'idx_doc_content_units_version_id' },
];

/** 取某个步骤在源码里的文本窗口：从它的 `name:` 到下一个步骤对象开头。 */
function stepSourceWindow(name) {
  const start = REPO_SOURCE.indexOf(`name: '${name}'`);
  assert.ok(start >= 0, `scripts/upgrade-database.js 里找不到步骤：${name}`);
  const next = REPO_SOURCE.indexOf('\n  {\n', start + name.length);
  return REPO_SOURCE.slice(start, next > 0 ? next : start + 6000);
}

test('静态守卫：三个步骤附近必须仍有旧对象字面量与 hasIndex 否定式（不连库）', () => {
  for (const { name, legacyLiteral } of STEP_WINDOW_GUARDS) {
    const window = stepSourceWindow(name);
    assert.ok(
      window.includes(legacyLiteral),
      `${name}: 步骤附近找不到旧对象字面量 ${legacyLiteral}（「要求旧对象不在」被删了？）`,
    );
    assert.match(
      window,
      /!\s*await hasIndex\(|!hasOldIndex/,
      `${name}: 步骤附近找不到 hasIndex 的否定式用法（check 不再要求旧对象消失？）`,
    );
  }
});

test('静态守卫：三个步骤的 check 自身必须引用旧对象字面量（不连库）', () => {
  for (const { name, legacyLiteral } of STEP_WINDOW_GUARDS) {
    const checkSrc = findStep(name).check.toString();
    assert.ok(
      checkSrc.includes(legacyLiteral),
      `${name}: check 里没有引用 ${legacyLiteral}，说明 check 没核实旧对象已消失`,
    );
  }
});
