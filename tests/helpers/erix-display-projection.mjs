/**
 * 上游 `projectTranscriptForDisplay` 的本地副本（issue #1323）。
 *
 * 来源坐标：erix-agent v0.39.0 `bin/display/projection.js`（源：erix-llm-kit
 * `bin/display/projection.js`）。上游 0.35 起不再从包根导出
 * `projectTranscriptForDisplay`，本仓测试需要它作为「宿主显示投影」的真值参考，
 * 故逐字抄一份。
 *
 * 唯一改动：原文件 `import { FOLD_SUMMARY_MARKER } from
 * "../../src/compact/fold-statistical.js"` 改成下面的就地常量，值逐字取自上游
 * `src/compact/fold-statistical.js` 的 `FOLD_SUMMARY_MARKER`（v0.39.0）。
 * 上游若改这个标记，本副本必须跟着改。
 */

const FOLD_SUMMARY_MARKER = "【上下文折叠·v1·erix-9f6e2c】";

/**
 * Host display projection (issue #95).
 *
 * Pure, host-agnostic, side-effect-free view of `RoundRecord[]` (the raw result
 * of `TranscriptStore.load`). The engine's model-context contract keeps the
 * transcript byte-faithful; this module is the sanctioned *read side* view for
 * human-readable UI, so hosts do not have to invent a second lossy message
 * table. See `docs/host-consumer-contract.md` → "Host display projection".
 *
 * @typedef {{
 *   key: string,
 *   role: "user"|"assistant"|"system",
 *   text: string,
 *   blocks: object[],
 *   toolCalls?: { key:string, name:string, id?:string, argsSummary?:string,
 *     resultPreview?:string, isError?:boolean, executionStatus?:string,
 *     toolCallKey?:string, durationMs?:number }[],
 *   reasoning?: string,
 *   folded?: boolean,
 *   round?: number,
 *   ts?: string,
 *   meta: object
 * }} DisplayTurn
 */

/** Bounded one-line summary of the key tool arguments. */
const MAX_ARGS_PREVIEW = 120;
/** Bounded single argument value rendered inside that summary. */
const MAX_ARG_VALUE_PREVIEW = 60;
/** Bounded tool-result preview attached to a tool call. */
const MAX_RESULT_PREVIEW = 400;
/** Bounded fold-summary text rendered for a folded round. */
const MAX_FOLD_TEXT = 1200;
/** Preferred argument keys rendered first in a tool-call summary. */
const PREFERRED_ARG_KEYS = [
  "path", "file_path", "filepath", "file", "command", "cmd", "pattern",
  "query", "url", "dir", "directory", "name", "id", "content", "text",
];

const SYNTHETIC_TEXT_SOURCES = [
  { prefix: "【审计拦截】", source: "audit-intercept" },
  { prefix: "（附方向提示", source: "direction-hint" },
  { prefix: "方向提示：", source: "direction-hint" },
];

function isObject(value) {
  return value !== null && typeof value === "object";
}

function blocksOf(content) {
  if (typeof content === "string") {
    return content === "" ? [] : [{ type: "text", text: content }];
  }
  return Array.isArray(content) ? content.filter(isObject) : [];
}

function isReasoningBlock(block) {
  if (!isObject(block)) return false;
  if (block.type === "reasoning" || block.type === "thinking") return true;
  return isObject(block.payload) && block.payload.kind === "reasoning";
}

function reasoningBlockText(block) {
  if (!isReasoningBlock(block)) return "";
  if (typeof block.text === "string") return block.text;
  if (typeof block.thinking === "string") return block.thinking;
  if (isObject(block.payload)) {
    if (typeof block.payload.text === "string") return block.payload.text;
    if (typeof block.payload.reasoning_content === "string") {
      return block.payload.reasoning_content;
    }
  }
  return "";
}

function joinBlocks(blocks, predicate, map) {
  return blocks
    .filter((block) => isObject(block) && predicate(block))
    .map((block) => String(map(block) ?? ""))
    .filter((value) => value !== "")
    .join("\n");
}

function textOf(blocks) {
  return joinBlocks(blocks, (block) => !isReasoningBlock(block)
    && (block.type === "text" || typeof block.text === "string"
      || typeof block.thinking === "string"),
  (block) => (block.type === "text" || typeof block.text === "string"
    ? block.text
    : block.thinking));
}

function reasoningOf(blocks) {
  const joined = joinBlocks(blocks, isReasoningBlock, reasoningBlockText);
  return joined === "" ? undefined : joined;
}

// issue #854：预览的唯一收口。预算 maxChars 按码点算，不按
// UTF-16 代码单元算：旧写法 `${text.slice(0, maxChars)}…` 的切点
// 可以落在代理对中间，末尾于是剩一个孤立代理（实测 `'a'.repeat(399)`
// 接 emoji 再接 `tail`，切到 400 个代码单元后末位是 0xD83D）。那不是
// 合法字符，而预览经宿主（erix-station 的 folded 接口）原样透传，
// 脏字符就直接进了用户界面。收口只在这一处：八个调用点一起受益，
// 不逐个调用点打补丁。只改安全性、不改可观测行为——纯 BMP 输入的
// 码点数 == 代码单元数，输出与旧实现逐字相同（同一条早退、同样的
// `…` 后缀、同样的 length）；非 BMP 输入只是不再被切成两半。
function truncated(value, maxChars) {
  const text = String(value ?? "");
  // 快路径：代码单元数已在预算内，码点数必然也在预算内 ⇒ 原样返回
  // （与旧实现同一条早退）。
  if (text.length <= maxChars) return text;
  // 慢路径最多走 maxChars + 1 个码点：units 累加每个码点自己的代码
  // 单元数（BMP 算 1、辅助平面算 2），所以切点恒落在码点边界上，而
  // 大工具结果也不会被整体展开成码点数组。
  let units = 0;
  let points = 0;
  for (const char of text) {
    if (points === maxChars) return `${text.slice(0, units)}…`;
    points += 1;
    units += char.length;
  }
  // 走到这里 = 代码单元超预算而码点没超（预算 400、输入 250 个 emoji
  // 即 500 代码单元 / 250 码点）：预算的口径是码点，它无需截断 ⇒ 原样
  // 返回，也不产生孤立代理。
  return text;
}

function summarizeArgs(input) {
  if (!isObject(input)) {
    const raw = input === undefined || input === null ? "" : safeStringify(input);
    return raw === "" ? undefined : truncated(raw, MAX_ARGS_PREVIEW);
  }
  const keys = Object.keys(input);
  if (keys.length === 0) return undefined;
  const preferred = PREFERRED_ARG_KEYS.filter((key) => keys.includes(key));
  const rest = keys.filter((key) => !preferred.includes(key));
  const parts = [];
  for (const key of [...preferred, ...rest]) {
    if (parts.join(", ").length >= MAX_ARGS_PREVIEW) break;
    const value = input[key];
    const rendered = typeof value === "string"
      ? value
      : value === undefined || value === null ? "" : safeStringify(value);
    if (rendered === "") continue;
    parts.push(`${key}=${truncated(rendered, MAX_ARG_VALUE_PREVIEW)}`);
  }
  if (parts.length === 0) return undefined;
  return truncated(parts.join(", "), MAX_ARGS_PREVIEW);
}

function safeStringify(value) {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function toolCallsOf(blocks) {
  const calls = blocks
    .filter((block) => isObject(block) && block.type === "tool_use")
    .map((block) => {
      const argsSummary = summarizeArgs(block.input);
      // 引擎身份键（工单 261014 T1 / issue #284）：与配对结果块的 `erix.toolCallKey` 同值，
      // 跳 resume/replay 不重生。它与位置型 `key` 是两件事：`key` 仍是投影局部展示键。
      const toolCallKey = typeof block.erix?.toolCallKey === "string" && block.erix.toolCallKey !== ""
        ? block.erix.toolCallKey
        : undefined;
      return {
        name: String(block.name ?? ""),
        ...(block.id === undefined ? {} : { id: String(block.id) }),
        ...(toolCallKey === undefined ? {} : { toolCallKey }),
        ...(argsSummary === undefined ? {} : { argsSummary }),
      };
    });
  return calls.length > 0 ? calls : undefined;
}

function toolResultsOf(messages) {
  const results = new Map();
  for (const message of messages) {
    for (const block of blocksOf(message?.content)) {
      if (!isObject(block) || block.type !== "tool_result") continue;
      if (typeof block.tool_use_id !== "string") continue;
      const preview = truncated(toolResultText(block), MAX_RESULT_PREVIEW);
      // 白名单合并（契约里已钉住）：不显式取值就看不见，所以引擎命名空间里那两个新字段必须点名取。
      const erix = isObject(block.erix) ? block.erix : undefined;
      // 优先级（工单 261014 T2 §2.2）：**`erix` 优先，顶层只作旧记录回退**。T1 双写期这里是
      // 顶层优先（两边同值时看不出来），停写后顶层只会出现在升级前落盘的记录上——那种记录
      // 本来就没有 `erix`，回退仍然服务得到；而两值不相等时该信引擎命名空间那一份。
      const executionStatus = typeof erix?.executionStatus === "string"
        ? erix.executionStatus
        : (typeof block.executionStatus === "string" ? block.executionStatus : undefined);
      results.set(block.tool_use_id, {
        ...(preview === "" ? {} : { resultPreview: preview }),
        ...(block.is_error === undefined ? {} : { isError: block.is_error === true }),
        ...(executionStatus === undefined ? {} : { executionStatus }),
        ...(typeof erix?.toolCallKey === "string" && erix.toolCallKey !== ""
          ? { toolCallKey: erix.toolCallKey }
          : {}),
        // `durationMs` 缺失 = 未知，**不是 0**（未执行 / 中断重放 / 未 settle 都没有该字段）。
        ...(typeof erix?.durationMs === "number" && Number.isFinite(erix.durationMs)
          ? { durationMs: erix.durationMs }
          : {}),
      });
    }
  }
  return results;
}

function toolResultText(block) {
  const content = block?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((item) => isObject(item) && typeof item.text === "string")
      .map((item) => item.text)
      .join("\n");
  }
  return isObject(content) ? safeStringify(content) : String(content ?? "");
}

function syntheticInfo(message, text) {
  const meta = isObject(message?.meta) ? message.meta : undefined;
  if (typeof meta?.source === "string" && meta.source !== "") {
    return { synthetic: true, source: meta.source };
  }
  for (const { prefix, source } of SYNTHETIC_TEXT_SOURCES) {
    if (typeof text === "string" && text.startsWith(prefix)) {
      return { synthetic: true, source, sourceInferred: true };
    }
  }
  if (message?.role === "system") return { synthetic: true, source: "system" };
  return { synthetic: false };
}

/**
 * The fold summary is prepended as its own text block at the head of the task
 * message (see `mergedFoldSummaryContent`), so a resumed seed record carries it
 * inside a `user` message. Keep it out of the user bubble and surface it as its
 * own system line instead. Legacy single-block shapes (marker inline with the
 * task text) are split at the marker.
 */
function splitFoldBlocks(blocks) {
  const foldParts = [];
  const contentBlocks = [];
  for (const block of blocks) {
    const text = typeof block?.text === "string" ? block.text : undefined;
    const index = text === undefined ? -1 : text.indexOf(FOLD_SUMMARY_MARKER);
    if (index < 0) {
      contentBlocks.push(block);
      continue;
    }
    const afterMarker = text.slice(index);
    // A block that starts with the marker is the engine's fold-summary block: keep
    // its whole body (marker line, footprint, navigation, stubs, recovery hint,
    // anchor index). Inline legacy shapes end the section at the first blank line.
    const boundary = index === 0 ? -1 : afterMarker.indexOf("\n\n");
    const foldRaw = boundary < 0 ? afterMarker : afterMarker.slice(0, boundary);
    const tail = boundary < 0 ? "" : afterMarker.slice(boundary + 2);
    const foldText = foldRaw.split("\n").slice(0, 20).join("\n");
    if (foldText.trim() !== "") foldParts.push(truncated(foldText, MAX_FOLD_TEXT));
    const head = `${text.slice(0, index).trim()}
${tail.trim()}`.trim();
    if (head !== "") contentBlocks.push({ ...block, text: head });
  }
  return {
    foldText: foldParts.length > 0 ? foldParts.join("\n") : undefined,
    blocks: contentBlocks,
  };
}

function markedFoldSummaryText(record) {
  const sources = [
    ...(Array.isArray(record?.messages) ? record.messages : []),
    ...(Array.isArray(record?.foldedPayload) ? record.foldedPayload : []),
  ];
  for (const message of sources) {
    const { foldText } = splitFoldBlocks(blocksOf(message?.content));
    if (foldText !== undefined) return foldText;
  }
  return undefined;
}

function composedFoldText(record) {
  const range = isObject(record?.foldedRoundRange) ? record.foldedRoundRange : undefined;
  const parts = [];
  if (range !== undefined
    && Number.isSafeInteger(range.from) && Number.isSafeInteger(range.to)) {
    parts.push(`早期第 ${range.from}–${range.to} 轮已折叠。`);
  } else {
    parts.push("更早的轮次已折叠。");
  }
  const summary = record?.summary;
  if (isObject(summary)) {
    const action = typeof summary.action === "string" ? summary.action : "";
    const note = typeof summary.note === "string" ? summary.note : "";
    const line = [action, note].filter((part) => part !== "").join("：");
    if (line !== "") parts.push(`轮次摘要：${line}`);
  }
  const navigation = isObject(record?.navigationRecord) ? record.navigationRecord : undefined;
  if (navigation !== undefined) {
    const artifacts = Array.isArray(navigation.artifacts) ? navigation.artifacts : [];
    parts.push(
      `导航记录：${artifacts.length} 个归档产物${navigation.truncated === true ? "（已截断）" : ""}。`,
    );
  }
  return truncated(parts.join("\n"), MAX_FOLD_TEXT);
}

function roundOf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function recordBase(record) {
  const round = roundOf(record?.round);
  return {
    ...(round === undefined ? {} : { round }),
    ...(typeof record?.ts === "string" ? { ts: record.ts } : {}),
  };
}

function recordMeta(record, extra = {}) {
  const meta = { ...extra };
  if (isObject(record?.response)) {
    if (typeof record.response.stopReason === "string") {
      meta.stopReason = record.response.stopReason;
    }
    // issue #438：`meta.usage` **刻意**仍是 `record.response.usage`——那一发的历史语义（本轮**最后一发**
    // 响应的用量），issue #438 一个字都没换。逐轮账是 `record.usage`（本轮全部响应的累计），引擎开销是
    // `record.engineUsage`；**不**在这里加 `meta.roundUsage`：那是加法键改动，本单不做（改投影的消费面
    // 要单开一票）。口径见 `docs/host-consumer-contract.md`「Usage accounting: the round ledger vs
    // engine overhead (issue #438)」。
    if (isObject(record.response.usage)) meta.usage = record.response.usage;
  }
  if (Number.isFinite(Number(record?.toolUses))) meta.toolUses = Number(record.toolUses);
  if (record?.summary !== undefined) meta.summary = record.summary;
  if (isObject(record?.judge)) meta.judge = record.judge;
  if (isObject(record?.wrapup)) meta.wrapup = record.wrapup;
  if (typeof record?.dedupKey === "string") meta.dedupKey = record.dedupKey;
  return meta;
}

function projectRecord(record, recordIndex) {
  const entries = [];
  if (!isObject(record)) return entries;

  const messages = Array.isArray(record.messages)
    ? record.messages.filter(isObject)
    : [];
  const base = recordBase(record);
  // `record.response` 的**元数据**（stopReason / usage）仍然照旧读它；正文的来源已换到消息行（见下）。
  const hasResponse = record?.response !== undefined && record?.response !== null;

  const emittedFoldTexts = new Set();
  const pushFoldEntry = (text, extraMeta = {}) => {
    const value = truncated(String(text ?? ""), MAX_FOLD_TEXT);
    if (value === "" || emittedFoldTexts.has(value)) return;
    emittedFoldTexts.add(value);
    entries.push({
      role: "system",
      text: value,
      blocks: [],
      folded: true,
      ...base,
      meta: recordMeta(record, { synthetic: true, source: "fold-summary", ...extraMeta }),
    });
  };

  if (record.folded === true) {
    const range = isObject(record.foldedRoundRange) ? record.foldedRoundRange : undefined;
    const navigation = isObject(record.navigationRecord) ? record.navigationRecord : undefined;
    pushFoldEntry(markedFoldSummaryText(record) ?? composedFoldText(record), {
      ...(range === undefined ? {} : { foldedRoundRange: range }),
      ...(navigation === undefined ? {} : { navigationRecord: navigation }),
      ...(Array.isArray(record.foldedPayload)
        ? { foldedPayloadMessages: record.foldedPayload.length }
        : {}),
    });
  }

  for (const message of messages) {
    if (message.role !== "user" && message.role !== "system") continue;
    const split = splitFoldBlocks(blocksOf(message.content));
    const blocks = split.blocks;
    if (split.foldText !== undefined) pushFoldEntry(split.foldText);
    const text = textOf(blocks);
    if (text === "") continue; // tool-result-only messages are model plumbing
    const synthetic = syntheticInfo(message, text);
    const messageSource = isObject(message.meta) ? message.meta.source : undefined;
    entries.push({
      role: message.role === "system" ? "system" : "user",
      text,
      blocks,
      ...base,
      meta: recordMeta(record, {
        synthetic: synthetic.synthetic,
        ...(synthetic.sourceInferred === true ? { sourceInferred: true } : {}),
        ...(typeof messageSource === "string" && messageSource !== ""
          ? { source: messageSource }
          : (synthetic.source === undefined ? {} : { source: synthetic.source })),
      }),
    });
  }

  // assistant 条目的形状工厂：字段名与含义逐字不变（`text`/`blocks`/`toolCalls`/`reasoning`/`meta`），
  // 宿主（touwaka）与 CLI 都在读这套形状；这里只换「正文从哪来」，不换「条目长什么样」。
  /** @param {object[]} blocks @param {object} [extraMeta] */
  const assistantEntryFrom = (blocks, extraMeta = {}) => {
    const toolCalls = toolCallsOf(blocks);
    const reasoning = reasoningOf(blocks);
    return {
      role: "assistant",
      text: textOf(blocks),
      blocks,
      ...(toolCalls === undefined ? {} : { toolCalls }),
      ...(reasoning === undefined ? {} : { reasoning }),
      ...base,
      meta: recordMeta(record, { synthetic: false, ...extraMeta }),
    };
  };

  // issue #335 第一步：**正本在消息行**。#334 之后一条 assistant 消息一成型就落盘、恢复也只认它，
  // 而轮行的 `response.content` 只是同一份正文的第二副本（两份谁是真的没有机制保证）。所以展示
  // 侧改为优先读折叠后的轮内消息 `record.messages` 里那条 assistant 消息。两份副本同时在场时**只按
  // 消息行那一份出条目**（照每条 assistant 消息各一条，与改造前的 messages 分支同规则），不会再出现
  // 「response 一条 + messages 一条」的重复显示；改造前一轮里第二条 assistant 消息（forced-final /
  // 续写）会被 response 副本遮住，现在看得见——真实账本实测输出与改造前逐字相同（见工单报告）。
  /** @type {object[]} */
  const assistantMessageEntries = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const blocks = blocksOf(message.content);
    if (blocks.length === 0) continue;
    assistantMessageEntries.push(assistantEntryFrom(blocks));
  }

  let assistantEntry;
  if (assistantMessageEntries.length > 0) {
    entries.push(...assistantMessageEntries);
  } else {
    // 回退分支（老账本 / 宿主手写的行）：轮内消息里没有 assistant 正文时，退回轮行的
    // `response.content`。#335 第二步**停写** `response.content` 之后，这条分支只服务两类行：
    // 改造前落盘的老账本，以及 touwaka 宿主自己手写 `response.content` 的轮行。
    const responseBlocks = blocksOf(record?.response?.content);
    if (responseBlocks.length > 0) {
      assistantEntry = assistantEntryFrom(responseBlocks);
    } else {
      const fallbackText = typeof record.textPreview === "string" ? record.textPreview : "";
      if (fallbackText !== "") {
        // 预览兜底：只有文本、没有块（与改造前逐字一致：`blocks: []`、`text` 就是 textPreview 本身）。
        assistantEntry = { ...assistantEntryFrom([], { source: "textPreview" }), text: fallbackText };
      }
    }
  }
  if (assistantEntry !== undefined) entries.push(assistantEntry);

  if (!hasResponse && isObject(record.wrapup)
    && !entries.some((entry) => entry.role === "assistant")) {
    entries.push({
      role: "system",
      text: truncated(String(record.wrapup.summary ?? ""), MAX_FOLD_TEXT),
      blocks: [],
      ...base,
      meta: recordMeta(record, { synthetic: true, source: "wrapup" }),
    });
  }

  const results = toolResultsOf(messages);
  for (const entry of entries) {
    for (const call of entry.toolCalls ?? []) {
      const result = call.id === undefined ? undefined : results.get(call.id);
      if (result === undefined) continue;
      // 身份键以调用块自己的值为准，结果侧只在块上缺位时补位（其余展示字段照旧由结果覆盖）：
      // 同一个调用在两条线上本应同一个值，真不同那就是摊平输入，不能让结果侧悄悄改写调用侧。
      const merged = typeof call.toolCallKey === "string" && call.toolCallKey !== ""
        ? { ...result, toolCallKey: call.toolCallKey }
        : result;
      Object.assign(call, merged);
    }
  }

  const round = roundOf(record?.round);
  const roundToken = round === undefined ? "?" : String(round);
  for (const [entryIndex, entry] of entries.entries()) {
    entry.key = `${roundToken}#${recordIndex}:${entryIndex}`;
    for (const [toolCallIndex, call] of (entry.toolCalls ?? []).entries()) {
      call.key = `${entry.key}:t${toolCallIndex}`;
    }
  }
  return entries;
}

/**
 * Project transcript records into host-facing display turns.
 *
 * - Deterministic and side-effect free; input records are never mutated.
 * - Accepts any subset of `RoundRecord[]` (e.g. `load()` output, or a filtered
 *   slice); tolerates missing `ts`, missing `response`, missing `messages`,
 *   missing `round`, string content, and non-object records without throwing.
 * - Output is ordered by `round` ascending; records without a usable `round`
 *   keep their input order and sort last (stable).
 *
 * @param {object[]} records
 * @returns {DisplayTurn[]}
 */
export function projectTranscriptForDisplay(records) {
  if (!Array.isArray(records)) return [];
  const decorated = records
    .map((record, index) => ({
      record,
      index,
      round: roundOf(record?.round) ?? Number.MAX_SAFE_INTEGER,
    }))
    .sort((left, right) => (left.round - right.round) || (left.index - right.index));
  return decorated.flatMap(({ record, index }) => projectRecord(record, index));
}
