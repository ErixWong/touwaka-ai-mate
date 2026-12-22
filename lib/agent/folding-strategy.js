/**
 * erix 折叠配置面（issue #1277 / #1323）。
 *
 * ## 0.39 现状：不再传 `strategy`
 *
 * erix-agent 0.35（#898 第二刀）删掉了 `context.strategy` 的**名字形态**，同时删掉
 * 零 LLM 两档（`sliding-window` / `fold-statistical`）与库层机械兜底
 * （`createSlidingWindowStrategy`），也删掉了「没配策略 ⇒ 走兜底并发
 * `compaction_strategy_fallback`」这条路径。现在引擎只有一种折叠：**内置 `fold-llm`**，
 * 摘要器由引擎用**本次 run 的 provider** 注入，缺省（不传 `strategy`）就是它。
 *
 * 所以本模块**不再输出 `strategy` 键**：`runErix()` 交给引擎的折叠配置只剩
 * `budgetTokens` / `keepRounds` / `stripHistoricalImages` 三格数据，外加下面两个摘要器死线旋钮
 * （经上游 `foldLlmOptions` 生效）。
 *
 * 旧环境变量 `ERIX_FOLDING_STRATEGY` 与它的三值域 / 非法值报错随上游一起**删除**：
 * 那三档里有两档在 0.35 已不存在，留着等于给运维一个「配了也没用」的开关。
 *
 * ## 摘要器失败面（保留）
 *
 * 摘要器坏 / 超时 / 空文本 ⇒ 本次 run 以 `failed` 收尾（`errorCode=summarizer_failed`），
 * 是用户可见的硬失败；这是有意取舍（0.30 之前引擎会静默降级成统计摘要，erix-agent #661
 * 改成了终局错误）。可读化与留证在 `lib/agent/fold-failure.js`。
 *
 * 引擎侧在**装配期**校验这两个上限（`validateFoldSummarizerCaps`）：`null` / `0` /
 * 负数 / 小数 / 字符串一律 `TypeError`，不会静默失效——所以环境变量写错是启动即爆，
 * 不是等真发生折叠那一轮才爆。
 */

/**
 * 折叠摘要器的两层死线（引擎默认都是 **30_000ms**）：
 *   · `summarizerTimeoutMs` —— provider 层**单发**超时；
 *   · `summarizerBudgetMs`  —— 策略层**整条步骤**死线（首发 + 超窗自愈共用）。
 *
 * 为什么本实例必须抬高：我们有进程级上游闸门 `LLM_MAX_CONCURRENCY`（默认 4），
 * 摘要那一发要排队。长流式轮次占满四个槽时，30s 根本排不到，引擎直接 abort
 * → `summarizer_failed` 终局失败（实测 12h：36 次 `empty_summary` + 14 次 `timeout`，
 * 时间线对得上「发出 → 闸门 active=4/4 → 整 30s 后 Request aborted by user」）。
 * 插队修顺序、这两个旋钮修耐性，两边都上才能不复发。
 */
export const FOLD_SUMMARIZER_TIMEOUT_ENV = 'ERIX_FOLD_SUMMARIZER_TIMEOUT_MS';
export const FOLD_SUMMARIZER_BUDGET_ENV = 'ERIX_FOLD_SUMMARIZER_BUDGET_MS';
const DEFAULT_SUMMARIZER_TIMEOUT_MS = 120_000;
// 预算包「首发 + 超窗自愈」，必须大于单发超时，否则单发还没跑完就被步骤死线砍掉。
const DEFAULT_SUMMARIZER_BUDGET_MS = 180_000;

function resolveSummarizerCap(raw, fallback, envName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(String(raw).trim());
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(
      `[folding-strategy] ${envName} 必须是正整数毫秒，收到: ${JSON.stringify(raw)}`
    );
  }
  return value;
}

/**
 * 造 `config.folding.context`——引擎侧折叠配置的**唯一**装配点。
 *
 * 数据成员：`budgetTokens` / `keepRounds` 由调用点按既有环境变量算好传进来；
 * `stripHistoricalImages` 恒 `true`（与改造前逐字一致）。
 * **没有 `strategy` 键**：erix 0.35 起缺省即内置 `fold-llm`（见文件头）。
 *
 * @param {{
 *   budgetTokens: number,
 *   keepRounds: number,
 *   stripHistoricalImages?: boolean,
 *   env?: Record<string, string|undefined>,
 * }} params
 * @returns {{budgetTokens: number, keepRounds: number, stripHistoricalImages: boolean,
 *   summarizerTimeoutMs: number, summarizerBudgetMs: number}}
 */
export function buildFoldingContext({
  budgetTokens,
  keepRounds,
  stripHistoricalImages = true,
  env = process.env,
} = {}) {
  const summarizerTimeoutMs = resolveSummarizerCap(
    env?.[FOLD_SUMMARIZER_TIMEOUT_ENV],
    DEFAULT_SUMMARIZER_TIMEOUT_MS,
    FOLD_SUMMARIZER_TIMEOUT_ENV
  );
  return {
    budgetTokens,
    keepRounds,
    stripHistoricalImages,
    summarizerTimeoutMs,
    summarizerBudgetMs: resolveSummarizerCap(
      env?.[FOLD_SUMMARIZER_BUDGET_ENV],
      Math.max(DEFAULT_SUMMARIZER_BUDGET_MS, summarizerTimeoutMs),
      FOLD_SUMMARIZER_BUDGET_ENV
    ),
  };
}
