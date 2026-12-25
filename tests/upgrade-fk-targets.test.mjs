/**
 * issue #1332：三个「先删后建外键」步骤的显式目标清单 —— 不连库的静态守卫。
 *
 * 跑法：`node --test tests/upgrade-fk-targets.test.mjs`（单跑必须过，不连库）。
 * 只做两件可机械判定的事（本仓纪律：闸只管可机械判定的事实，不审文本语义）：
 *   ① 目标清单形状：19 条、name 无重复、每条七个字段齐全且 deleteRule/updateRule 非空；
 *   ② 三个 FK 步骤的 check 里必须引用「目标清单驱动的共用谓词 findUnsatisfiedFkTargets」
 *      以及各自的目标清单符号，而不是旧的「mini_app_rows 是否消失 / 列宽是否够」单看哨兵。
 *
 * 连库的行为测试（真 DROP→自愈）在 tests/llm-kit-adapters/upgrade-fk-selfheal.test.mjs。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MIGRATIONS,
  TARGET_FKS_1326,
  EXTENSION_TABLE_FKS,
  ATTACHMENTS_CREATED_BY_FK,
} from '../scripts/upgrade-database.js';

const REQUIRED_FIELDS = ['name', 'table', 'column', 'refTable', 'refColumn', 'deleteRule', 'updateRule'];

function assertShape(list, label) {
  assert.ok(Array.isArray(list), `${label} 必须是数组`);
  const names = list.map((x) => x.name);
  assert.equal(new Set(names).size, names.length, `${label}: name 有重复`);
  for (const x of list) {
    for (const field of REQUIRED_FIELDS) {
      assert.ok(Object.prototype.hasOwnProperty.call(x, field), `${label}.${x.name} 缺字段 ${field}`);
      assert.ok(typeof x[field] === 'string' && x[field].trim() !== '', `${label}.${x.name}.${field} 必须是非空字符串`);
    }
  }
}

test('#1326 目标清单：恰好 19 条，name 无重复，七字段齐全且 deleteRule/updateRule 非空', () => {
  assert.equal(TARGET_FKS_1326.length, 19, 'TARGET_FKS_1326 应为 19 条');
  assertShape(TARGET_FKS_1326, 'TARGET_FKS_1326');
});

test('扩展表与 attachments 目标清单：字段齐全、deleteRule/updateRule 非空', () => {
  assertShape(EXTENSION_TABLE_FKS, 'EXTENSION_TABLE_FKS');
  assertShape([ATTACHMENTS_CREATED_BY_FK], 'ATTACHMENTS_CREATED_BY_FK');
});

function findStep(name) {
  const step = MIGRATIONS.find((m) => m.name === name);
  assert.ok(step, `MIGRATIONS 里找不到步骤：${name}`);
  return step;
}

// 最小静态守卫：三个 FK 步骤的 check 必须是「目标清单驱动」（调用共用谓词 + 引用各自清单符号），
// 而不是各自另写「旧引用是否消失 / 列宽是否够」的单哨兵。只断言标识符出现，不审语义细节。
const FK_STEPS = [
  { name: 'app_invoice/contract extension tables FK migrate to autonomous tables', targetSymbol: 'EXTENSION_TABLE_FKS' },
  { name: 'attachments.created_by length upgrade', targetSymbol: 'ATTACHMENTS_CREATED_BY_FK' },
  { name: 'widen id columns to varchar(32) (#1326)', targetSymbol: 'TARGET_FKS_1326' },
];

for (const { name, targetSymbol } of FK_STEPS) {
  test(`check 引用目标清单驱动的共用谓词（步骤：${name}）`, () => {
    const src = findStep(name).check.toString();
    assert.match(src, /findUnsatisfiedFkTargets/, `${name}: check 未调用共用谓词 findUnsatisfiedFkTargets`);
    assert.ok(src.includes(targetSymbol), `${name}: check 未引用目标清单 ${targetSymbol}`);
  });
}
