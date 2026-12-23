/**
 * 阶段 2 · 切片 A1（issue #1227）：把**上游真契约套件**接到真库 + 真适配器上跑。
 *
 * 上游 erix-agent 0.29.0 的 `package.json` 已导出契约套件子路径：
 *   exports["./contract-tests"] = "./test/contract/index.js"
 * 其中 `transcriptStoreContract(label, createStore)` 是 TranscriptStore 的官方判据。
 * 本文件不再本地复刻断言（那是 `transcript-store.contract.test.mjs` 的旧做法），
 * 而是**直接 import 上游套件**，用生产同一条适配链：
 *   tests → `createErixStore({ db, requestContext })`（lib/llm-kit-adapters/loop-bridge.js）
 *         → `createTouwakaTranscriptStore`（lib/llm-kit-adapters/transcript-store.js）
 *         → 真实 MariaDB `llm_kit_test`
 * 这样跑出来的红/绿就是「上游判据 × 我们的实现」的真实差集，是阶段 2 的工作清单。
 *
 * ── 套件规模（0.39.0 实测）──────────────────────────────────────────────────────────
 * `grep -c '^  test(' node_modules/erix-agent/test/contract/transcript-store.js` = **26** 格。
 *
 * ── 可选 capability 面（本项目**有意不实现**）与 skip-pattern（issue #1323）──────────
 * 上游 #78 把能力分两级：必需面 = {appendRound, load}；run-state / recovery / 折叠原始行读口
 * 为**可选**。本仓 README / store 文件头明确「可选端口有意不实现，引擎每方法发一条
 * persistence_capability_degraded 诊断后跳过，run 正常执行」——这是**合法降级**。
 *
 * erix-agent 0.39 的两处变化让 `--test-skip-pattern` **不再需要**（三个入口的 pattern 已清空）：
 *   1. run snapshot 族（`saveRunSnapshot` / `loadLatestRunSnapshot`）已随 0.33 #838 退役，
 *      上游套件里那 3 格不存在了；
 *   2. 剩下的 run-state 4 格改成 `capabilityPresent(store, "runState", ...)` 守卫：store 没有
 *      这些方法时**记账后早退**（不调可选方法、不失败），实现了才真断言并计数（issue #739
 *      「能力守卫成对」）。所以 26 格全部照跑、0 格被过滤，实测全绿。
 * 仍然**禁止**去实现假 run-state / 假 snapshot 来把降级日志压掉（那会把「未实现」伪装成「已实现」）。
 *
 * 除可选 capability 面外，其余格覆盖：
 *   - 0.23 折叠义务 4 格（消息行折回载体 / 折叠幂等 / 「两份都留」守卫 / thinking+tool_use 块）；
 *   - 0.22 payload 冲突判据 4 格（同 payload 幂等 / 崩溃重跑幂等 / 异 payload 报冲突 /
 *     数组顺序 / 宿主未知字段 / roundKey 回落）；
 *   - 0.17 成对快路径探针 2 格（loadByDedupKey / loadMaxRound 与 load 事实一致；nullish 判据）。
 *
 * ── 两个 npm 脚本、同一份判据（切片 A 单独成脚本 → 切片 B2 并入主清单）─────────────
 * 切片 A 落地时这里**必然有若干格是红的**（同 key 异 payload 我们仍是 `INSERT IGNORE`
 * 静默，上游要求 `code:"dedup_payload_conflict"`），并进 `test:llm-kit` 会让回归门禁长期
 * 红着，故先独立成 `npm run test:store-contract`。
 * **#1227 阶段 2 切片 B2 起 4 格红全转绿**，本文件与本目录的
 * `transcript-store-key-shape-matrix.test.mjs` 已并入 `test:llm-kit` 的文件清单 ⇒
 * 「上游改落盘形状时我们 CI 先红」真正接上了。
 * `test:store-contract` 脚本**保留**（只想跑这 26 格时用，不必等全套）。
 * 三个入口（`test:llm-kit` / `test:store-contract` / `scripts/run-tests.mjs`）的 skip-pattern
 * 自 #1323 起统一为**空**（守卫格 `tests/quarantine-manifest.test.mjs` 钉死）。
 *
 * ── 禁止事项（本文件的设计约束）────────────────────────────────────────────────────
 * · 不放宽上游断言、不 skip、不改 lib/ 运行代码；
 * · 不实现假 saveRunSnapshot/loadRunState 来消告警；
 * · 跑出多少红就报多少红（红名 + 报错原文进报告）。
 *
 * 凭据：~/.config/mcp/creds/touwaka-test-db.json（600，不入库）；缺失则 skip。
 */

import { test, after } from "node:test";

// logs/ 目录可能非本用户属主：屏蔽文件写入，别让日志权限错误掩盖数据库结果。
import logger from "../../lib/logger.js";
for (const method of ["info", "warn", "error", "debug"]) {
  if (typeof logger[method] === "function") logger[method] = () => {};
}

import { openTestDatabase, DEFAULT_CREDS_PATH } from "../helpers/test-db-guard.mjs";

// 生产默认档：canonical 真相（ERIX_TRANSCRIPT_READ_MODE 未配置时也是 new）。
// 显式钉住，避免外部 shell 残留 legacy 让结果含义漂移。
process.env.ERIX_TRANSCRIPT_READ_MODE = "new";

const { transcriptStoreContract } = await import("erix-agent/contract-tests");
const { createErixStore } = await import("../../lib/llm-kit-adapters/loop-bridge.js");

const dbCtx = await openTestDatabase();
const creds = dbCtx?.creds ?? null;
const CREDS_PATH = dbCtx?.credsPath ?? DEFAULT_CREDS_PATH;
const db = dbCtx?.db ?? null;

/**
 * 上游套件内部**硬编码**的 runId 全集（0.29.0 实测；它不导出 fixture，故只能列在这里）。
 * 上游每个用例都 `await createStore()` 要一个「干净的新 store」，而我们的 store 无状态、
 * 状态全在 DB 里 ⇒ 唯一能给出「干净」的方式是在 createStore 时清掉这些 runId 的行。
 * 刻意**不**给 runId 加前缀：套件里多处断言 dedupKey 字符串逐字等于
 * `${foldRunId}:engine:round:2` 之类，加前缀会改断言对象（等于改契约）。
 *
 * 维护提示：升级 erix-agent 后若上游新增了 runId，这里会漏清 → 表现为「第二次跑同一格时
 * 命中上一轮残留行」。升级时请对照 `node_modules/erix-agent/test/contract/transcript-store.js`
 * 复核本清单。
 */
export const CONTRACT_RUN_IDS = Object.freeze([
  "run-1",
  "same-round-order-run",
  "fidelity-run",
  "nonexistent-run",
  "run-a",
  "run-b",
  "snapshot-run",
  "missing-snapshot-run",
  "snapshot-state",
  "failed-run",
  "state-run",
  "missing-state-run",
  "fold-run",
  "probe-run",
  "probe-run-empty",
  "nullish-run",
  "dedup-run",
  "roundkey-run",
  "implicit-run",
]);

/**
 * 清掉契约 runId 的行（只清本清单，绝不 DELETE 全表）。
 * 删除顺序与 tests/llm-kit-adapters/transcript-store.contract.test.mjs#cleanup 一致：
 * 子行（messages / chat_tool_calls）→ canonical → 展示面 agent_rounds。
 *
 * @param {string[]} runIds
 */
async function purgeRuns(runIds) {
  if (!db) return;
  const [rounds] = await db.sequelize.query(
    "SELECT id FROM agent_rounds WHERE request_id IN (:runIds)",
    { replacements: { runIds } },
  );
  const roundIds = rounds.map((row) => row.id);
  if (roundIds.length > 0) {
    await db.sequelize.query(
      "DELETE FROM messages WHERE round_id IN (:roundIds)",
      { replacements: { roundIds } },
    );
    await db.sequelize.query(
      "DELETE FROM chat_tool_calls WHERE round_id IN (:roundIds)",
      { replacements: { roundIds } },
    );
  }
  // 兜底：历史残留的、round_id 已不在 agent_rounds 的子行也按 request_id 清掉
  await db.sequelize.query(
    "DELETE FROM messages WHERE request_id IN (:runIds)",
    { replacements: { runIds } },
  );
  await db.sequelize.query(
    "DELETE FROM chat_tool_calls WHERE request_id IN (:runIds)",
    { replacements: { runIds } },
  );
  await db.sequelize.query(
    "DELETE FROM agent_transcript_rounds WHERE request_id IN (:runIds)",
    { replacements: { runIds } },
  );
  await db.sequelize.query(
    "DELETE FROM agent_rounds WHERE request_id IN (:runIds)",
    { replacements: { runIds } },
  );
}

if (!creds) {
  test("上游 transcriptStoreContract × touwaka store（真实 MariaDB）", {
    skip: `缺少凭据 ${CREDS_PATH}`,
  }, () => {});
} else {
  const [userRows] = await db.sequelize.query("SELECT id FROM users LIMIT 1");
  const requestContext = {
    topic_id: null,
    user_id: userRows?.[0]?.id ?? "u_store_contract",
    expert_id: null,
  };

  // 上游要求「每次 createStore 返回干净的新 store」。生产适配链是无状态的，
  // 干净 = 先清掉本套件会写的那批 runId 的残留行，再返回同一个生产包装层。
  const createStore = async () => {
    await purgeRuns(CONTRACT_RUN_IDS);
    return createErixStore({ db, requestContext });
  };

  transcriptStoreContract("touwaka-mariadb", createStore);

  after(async () => {
    await purgeRuns(CONTRACT_RUN_IDS);
    if (typeof db.close === "function") {
      await db.close();
    } else if (db.sequelize) {
      await db.sequelize.close();
    }
  });
}
