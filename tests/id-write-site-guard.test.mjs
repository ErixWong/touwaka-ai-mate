// 调用点切换护栏（工单 #1326 切片 3b）：纯静态、不连库、不 import 业务模块，
// 只用 `fs` 扫生产源码目录 + 读 `lib/id.js` 的登记表做对账。放在 `tests/` ⇒ `scripts/run-tests.mjs`
// 会自动发现（磁盘扫描 `tests/**/*.test.{js,mjs}`）。
//
// 【为什么值得单列一份】切片 3b 把 99 个 `Utils.newID(length)` 调用点切成 `newId(kind)`。
//   「切了没」「新 kind 接线没」「legacy 别再涨」这三件事，只要没机器钉住，下一片就会悄悄退回去：
//   要么新表用了未接线/未登记的 kind，要么有人图省事又写 `Utils.newID`。本档把这三件事钉死。
//
// 【扫描口径】生产源码 = `server/`、`lib/`、`apps/`、`scripts/` 下递归的 `*.js`/`*.mjs`（跳过 node_modules）。
//   ⚠ 切片 4 起，legacy 棘轮那一格**不再逐字复刻**任务给的 grep（下面这条，只作历史留档）：
//     grep -rn "Utils\.newID(\|Utils\.default\.newID(" server lib apps scripts --include=*.js \
//       | grep -vE "^\S+:[0-9]+:\s*(\*|//)" | grep -v scripts/upgrade-database.js
//   旧口径有两处真盲区（独立审计 copilot 现验，切片 4 已修）：
//     · `--include=*.js` **完全不数 `.mjs`** ⇒ `scripts/*.mjs` 里新增 legacy 调用点看不见；
//     · `grep -v scripts/upgrade-database.js` 把该文件**整份排除** ⇒ 把该文件的用户种子
//       （现 `scripts/upgrade-database.js:4071`，任务书写作 `:4069`，同一行）的 `newId('user')`
//       退回 `Utils.newID(20)` 时，旧口径三格**全绿**（切片 3c 刚切好的东西当场退回而无人报警）。
//   新口径：`.js` + `.mjs` 都数；不再整份排除 `upgrade-database.js`，改为只丢「非调用点」的行
//   —— 行首是 `*`/`//` 的整行注释，以及行内含 `VARCHAR(` 或 `COMMENT ` 的 DDL 文本行
//   （今天 `upgrade-database.js` 仅剩的 2 处字面量 `:3305` 与 `:4011` 都是列 COMMENT 文本，正好被此规则丢掉，
//   所以「不再整份排除」既不放大噪声、又能抓住 `:4071` 那种真调用点）。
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

// 生产源码里 legacy `Utils.newID(` 的行号清单（新口径，见文件头【扫描口径】）。
// 返回 [{ file（相对 rootDir）, line（1 基）, text }]，方便断言失败时直接指出是谁涨了。
function collectLegacyNewIdSites(rootDir) {
  const sites = [];
  for (const root of SCAN_ROOTS) {
    const abs = path.join(rootDir, root);
    if (!fs.existsSync(abs)) continue; // 基线归档里可能缺某个根目录
    for (const file of collectProductionFiles(abs)) {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, index) => {
        if (!(line.includes('Utils.newID(') || line.includes('Utils.default.newID('))) return;
        const trimmed = line.trimStart();
        if (trimmed.startsWith('*') || trimmed.startsWith('//')) return; // 复刻 grep -vE "…:\s*(\*|//)"
        // DDL 文本行：列定义/列注释里抄的一句 `Utils.newID()` 不是调用点。
        if (line.includes('VARCHAR(') || line.includes('COMMENT ')) return;
        sites.push({ file: path.relative(rootDir, file), line: index + 1, text: trimmed });
      });
    }
  }
  return sites;
}

// 切换前 `Utils.newID` 生产路径残留基线（**新口径实测**，切片 4 重测后重钉）：
//   口径换了 ⇒ 数字必须重测，**不可**沿用旧口径的 149；
//   旧口径的两个数是 149（任务给定的切换前基线）/ 32（切片 3c 后的实测），
//   新口径是 144 / 26（下面两个常量）。两组数各自内部可比、跨口径不可比：
//   新口径多算了所有 `.mjs`、也不再整份排除 `upgrade-database.js`。
//   复现口径（与本文件 `collectLegacyNewIdSites` 逐字等价；`<root>` 是要数的那棵树）：
//     grep -rn "Utils\.newID(\|Utils\.default\.newID(" server lib apps scripts \
//       --include=*.js --include=*.mjs \
//       | grep -vE "^\S+:[0-9]+:\s*(\*|//)" \
//       | grep -v 'VARCHAR(' | grep -v 'COMMENT ' | wc -l
//   基线测法（在**本工作树**跑，别 cd 过去；实测 144，58 个文件）：
//     mkdir -p /tmp/base-baseline && git archive b79d5a4 server lib apps scripts | tar -x -C /tmp/base-baseline
//     # 用与格 2 同一个计数函数跑 /tmp/base-baseline（临时 mjs，别手算）
const LEGACY_BASELINE_BEFORE_SWITCH = 144;
// 切换后**实测**的真实残留数（先测后钉；不是 144 也不是 0）：
//   切片 3b 执行体交回时是 49；主 agent 验收时又补切了一处真漏（`lib/memory-system.js:1456 generateTopicId()`
//   写的是 `topics.id` 持久化主键，不是内存 id），降到 48。
//   切片 3c 把 `scripts/init-database.js` 的 16 处种子行切成 `newId(kind)` 后，
//   旧口径实测 32（旧数字保留在上面，供追溯）。
//   ⚠ 切片 4 换口径后**重新实测**：把本文件的 `collectLegacyNewIdSites(REPO_ROOT)` 跑在本工作树，
//   得 **26 处 / 18 个文件**（`server/` 6、`lib/` 7、`apps/` 1、`scripts/` 12；`upgrade-database.js` 贡献 0，
//   因为它剩下那 2 处字面量是 DDL 列 COMMENT 文本）。**先测后钉**的理由不变：常量就是棘轮上限，
//   拍脑袋往低下一个未实测的数会让一个与本切换无关的变异变红，往高留余量又让「退回一处已切调用点」漏红。
//   （本数随本文件一起提交；任何新改动都要在同口径下重测再调这个常量。）
const LEGACY_MEASURED_AFTER_SWITCH = 26;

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

test('格 2｜legacy 只许降不许升（棘轮）：新口径（*.js + *.mjs，DDL 文本行不算）的 Utils.newID 残留 <= 实测数 且 < 切换前基线', () => {
  // 注入什么变异会红：任何生产 `.js` **或 `.mjs`** 里新增一处 `Utils.newID(`（例 `scripts/seed-enterprises.mjs`
  // 加一行 `Utils.newID(20)`），或把已切的 `newId()` 改回去（例 `scripts/upgrade-database.js:4071` 的用户种子
  // 退回 `Utils.newID(20)`），都会让计数超过 LEGACY_MEASURED_AFTER_SWITCH ⇒ 棘轮红。
  // 后一例正是旧口径的盲区（旧口径整份排除该文件 ⇒ 三格全绿）；切换前基线 144 也钉死，防止有人把上限调高。
  const sites = collectLegacyNewIdSites(REPO_ROOT);
  const count = sites.length;
  assert.ok(
    count <= LEGACY_MEASURED_AFTER_SWITCH,
    `生产路径 Utils.newID 残留 ${count} 超过棘轮上限 ${LEGACY_MEASURED_AFTER_SWITCH}（切完不该再涨）；站点：${sites.map((s) => `${s.file}:${s.line}`).join(', ')}`,
  );
  assert.ok(
    count < LEGACY_BASELINE_BEFORE_SWITCH,
    `残留 ${count} 没比切换前基线 ${LEGACY_BASELINE_BEFORE_SWITCH} 少 —— 切换没生效？`,
  );
});

test('格 3｜已接线的 kind 不许挂豁免（反向覆盖）', () => {
  // 本格独立价值只在「已接线的 kind 不许挂豁免」：有人把一个**已经接线**的 kind 塞进 EXEMPT
  //   想蒙混「未接线」，`falselyExempt` 立刻红。
  // ⚠ 这里原本还有一条 `orphans` 子断言（谓词 `!EXEMPT.has(kind) && !kindIsWired(kind)`），
  //   与格 1 的 `unwired`（见上）**逐字相同** ⇒ 同一条真回归永远被格 1 先抓，本格只剩重复计功；
  //   独立审计（copilot）V8 现验后删除。格 1 不动，别把这条断言又搬回来。
  const falselyExempt = [...EXEMPT].filter((kind) => kindIsWired(kind));
  assert.deepEqual(
    falselyExempt,
    [],
    `这些 kind 已在生产代码里被 newId() 接上，却还挂在豁免清单里（应移出）：${falselyExempt.join(', ')}`,
  );
});
