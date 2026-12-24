// 调用点切换护栏（工单 #1326 切片 3b）：纯静态、不连库、不 import 业务模块，
// 只用 `fs` 扫生产源码目录 + 读 `lib/id.js` 的登记表做对账。放在 `tests/` ⇒ `scripts/run-tests.mjs`
// 会自动发现（磁盘扫描 `tests/**/*.test.{js,mjs}`）。
//
// 【为什么值得单列一份】切片 3b 把 99 个 `Utils.newID(length)` 调用点切成 `newId(kind)`。
//   「切了没」「新 kind 接线没」「legacy 别再涨」这三件事，只要没机器钉住，下一片就会悄悄退回去：
//   要么新表用了未接线/未登记的 kind，要么有人图省事又写 `Utils.newID`。本档把这三件事钉死。
//
// 【扫描口径】生产源码 = `server/`、`lib/`、`apps/`、`scripts/` 下递归的 `*.js`/`*.mjs`（跳过 node_modules）。
//   legacy 棘轮那一格**逐字复刻**任务给的 grep：
//     grep -rn "Utils\.newID(\|Utils\.default\.newID(" server lib apps scripts --include=*.js \
//       | grep -vE "^\S+:[0-9]+:\s*(\*|//)" | grep -v scripts/upgrade-database.js
//   ⇒ 只数 `*.js`（不数 `.mjs`，与 grep 的 --include=*.js 一致）、丢掉行首是 `*`/`//` 的整行注释、
//   丢掉 `scripts/upgrade-database.js`。⚠ 注意：这条 grep 也会数到 DDL COMMENT 文本与 `lib/id.js` 的
//   JSDoc（它们含字面量 `Utils.newID(` 但不是调用点）——这是**故意照搬 grep 表达式**，棘轮只认「同口径的数只降不升」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ID_PREFIXES } from '../lib/id.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_ROOTS = ['server', 'lib', 'apps', 'scripts'];

/** 递归收集生产源码文件（`.js`/`.mjs`），跳过 node_modules。 */
function collectProductionFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      collectProductionFiles(full, acc);
    } else if (/\.(js|mjs)$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

const PRODUCTION_FILES = SCAN_ROOTS.flatMap((root) =>
  collectProductionFiles(path.join(REPO_ROOT, root)),
);

/** 生产源码里是否出现 `newId('<kind>')`（单/双引号皆可）。 */
function kindIsWired(kind) {
  const re = new RegExp(`newId\\((['"])${kind}\\1\\)`);
  return PRODUCTION_FILES.some((f) => re.test(fs.readFileSync(f, 'utf8')));
}

// —— 豁免清单（显式写死；不许动态算，就是要逼「新增 kind 忘了接线」变红）——
//
// A) 本仓**无任何活跃生成点**的 kind（任务点名的 6 条，逐条理由）：
//    · `knowledge_base`  ：kb 家族整体退场，本仓没有创建知识库行的活跃代码路径。
//    · `kb_article`      ：同上，无活跃生成点。
//    · `kb_section`      ：同上，无活跃生成点。
//    · `kb_paragraph`    ：同上，无活跃生成点。
//    · `kb_tag`          ：同上，无活跃生成点。
//    · `doc_tag`         ：`doc_tags` 只被 `scripts/migrate-kb-to-doc-platform.js` 原样搬运 kb 老 id，
//                          没有任何「新生成」调用点（搬的是旧值，不产生新主键）。
const KINDS_WITH_NO_ACTIVE_GENERATION_POINT = Object.freeze([
  'knowledge_base',
  'kb_article',
  'kb_section',
  'kb_paragraph',
  'kb_tag',
  'doc_tag',
]);

// B) 曾由本豁免承接的 kind：`role` / `permission`——切片 3c 已接线。
//    历史上它们整仓唯一的生成点在 `scripts/init-database.js` 的 seed 阶段，而切片 3b 禁改该文件，
//    所以当时只能临时豁免；切片 3c 已把种子行切成 `newId('role')` / `newId('permission')`，
//    故本清单已整体删除（连同 EXEMPT 里的展开）。⚠ 不要把本清单留成空数组了事：
//    格 3 的 `falselyExempt` 子断言（已接线的 kind 不许挂豁免）仍然生效，
//    往 EXEMPT 里塞一个已接线 kind 依旧会红。

const EXEMPT = new Set([
  ...KINDS_WITH_NO_ACTIVE_GENERATION_POINT,
]);

// 切换前 `Utils.newID` 生产路径残留基线（任务给定）：
const LEGACY_BASELINE_BEFORE_SWITCH = 149;
// 切换后**实测**的真实残留数（先测后钉，不是 149 也不是 0）：
//   切片 3b 执行体交回时是 49；主 agent 验收时又补切了一处真漏（`lib/memory-system.js:1456 generateTopicId()`
//   写的是 `topics.id` 持久化主键，不是内存 id），降到 48。
//   切片 3c 把 `scripts/init-database.js` 的 16 处种子行切成 `newId(kind)` 后，
//   **先跑复现口径测出 32，再钉进本常量**（先测后钉的理由：常量就是棘轮上限，
//   拍脑袋往低下一个未实测的数，会让一个与本切换无关的变异变红；往高留余量，
//   又让「退回一处已切调用点」漏红）。
//   复现口径（与下方计数逐字等价，只数 `*.js`、丢注释行、丢 `scripts/upgrade-database.js`）：
//     grep -rn "Utils\.newID(\|Utils\.default\.newID(" server lib apps scripts --include=*.js \
//       | grep -vE "^\S+:[0-9]+:\s*(\*|//)" | grep -v scripts/upgrade-database.js | wc -l
const LEGACY_MEASURED_AFTER_SWITCH = 32;

test('格 1｜登记表 kind 真的接上了：每个非豁免 kind 在生产代码里都有 newId(kind)', () => {
  // 注入什么变异会红：把某个已接线调用点（例 `newId('task')`）改回 `Utils.newID(20)`，
  // 或新建一张表登记了 kind 却忘了在生成处调 `newId()` ⇒ 该 kind 无引用 ⇒ 红。
  const unwired = Object.keys(ID_PREFIXES)
    .filter((kind) => !EXEMPT.has(kind))
    .filter((kind) => !kindIsWired(kind));
  assert.deepEqual(
    unwired,
    [],
    `这些登记 kind 在生产代码里没有任何 newId('<kind>') 调用：${unwired.join(', ')}`,
  );
});

test('格 2｜legacy 只许降不许升（棘轮）：同 grep 口径的 Utils.newID 残留 <= 实测数 且 < 切换前基线', () => {
  // 注入什么变异会红：任何生产 `.js` 里新增一处 `Utils.newID(`（或把已切的 `newId()` 改回去），
  // 都会让计数超过 LEGACY_MEASURED_AFTER_SWITCH ⇒ 棘轮红。切换前基线 149 也钉死，防止有人把棘轮上限调高。
  let count = 0;
  for (const file of PRODUCTION_FILES) {
    if (!file.endsWith('.js')) continue; // 复刻 grep --include=*.js（不数 .mjs）
    if (path.normalize(file) === path.join(REPO_ROOT, 'scripts', 'upgrade-database.js')) continue;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      if (line.includes('Utils.newID(') || line.includes('Utils.default.newID(')) {
        const trimmed = line.trimStart();
        if (trimmed.startsWith('*') || trimmed.startsWith('//')) continue; // 复刻 grep -vE "…:\s*(\*|//)"
        count += 1;
      }
    }
  }
  assert.ok(
    count <= LEGACY_MEASURED_AFTER_SWITCH,
    `生产路径 Utils.newID 残留 ${count} 超过棘轮上限 ${LEGACY_MEASURED_AFTER_SWITCH}（切完不该再涨）`,
  );
  assert.ok(
    count < LEGACY_BASELINE_BEFORE_SWITCH,
    `残留 ${count} 没比切换前基线 ${LEGACY_BASELINE_BEFORE_SWITCH} 少 —— 切换没生效？`,
  );
});

test('格 3｜主键形状不再靠口头（反向覆盖）：每个登记 kind 都被 newId 引用或在豁免清单，且豁免项确实未被接线', () => {
  // 注入什么变异会红：往 ID_PREFIXES 加一个新 kind 却既不接线也不登记进豁免 ⇒ 红；
  // 或有人把一个**已经接线**的 kind 塞进豁免清单想蒙混过关 ⇒ 「豁免项确实未被接线」这条子断言红。
  const orphans = Object.keys(ID_PREFIXES).filter(
    (kind) => !EXEMPT.has(kind) && !kindIsWired(kind),
  );
  assert.deepEqual(
    orphans,
    [],
    `这些 kind 既没被 newId() 接上、也不在豁免清单里（新增 kind 忘了接线？）：${orphans.join(', ')}`,
  );

  const falselyExempt = [...EXEMPT].filter((kind) => kindIsWired(kind));
  assert.deepEqual(
    falselyExempt,
    [],
    `这些 kind 已在生产代码里被 newId() 接上，却还挂在豁免清单里（应移出）：${falselyExempt.join(', ')}`,
  );
});
