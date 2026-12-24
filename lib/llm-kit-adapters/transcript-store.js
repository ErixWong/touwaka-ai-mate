/**
 * touwaka TranscriptStore v2（issue #1134，erix-agent 0.14.0 capability 分级）
 *
 * 三层拆行持久化：一个 erix RoundRecord 落三张表——
 * - agent_rounds：一行 = 一轮（round 元数据 + record_json 其余字段）
 * - messages：一行 = 一个 canonical message 的非工具内容（text→content、
 *   reasoning→reasoning_content、multimodal→content 现有 JSON 形态）
 * - chat_tool_calls：一行 = 一次工具调用全生命周期（tool_use INSERT、
 *   tool_result 后续 UPSERT，主键 tool_use_id）
 *
 * 必需能力是 erix-agent 的 {appendRound, load}（0.14.0 #78 capability 分级）；
 * 0.39 读侧会给折出的消息 stamp 信封戳 `round_no` / `row_key` / `msg_seq`（**读时投影、
 * 不落库**；两档读法（拆行档 / legacy 档）都走上游 `foldMessageRows`）——它们与
 * `agent_rounds.round_no` / `dedup_key` 是两回事：前者是消息层面的稳定地址。
 * run-state/run snapshot 等可选 capability 有意不实现。U1 replay / U2 partialPersistence
 * 未启用；persistence_capability_degraded 诊断事件为预期（仅未实现可选 capability 时每方法一条），
 * run 正常执行，仅不支持中途 crash resume。
 *
 * load() 重组保真：拆行前的 RoundRecord 与 load() 输出在
 * round/ts/messages（含 tool_use/tool_result 块位置）/folded/foldedPayload
 * 上等价（erix-agent 0.14.0 在同一轮内先执行工具再落盘 appendRound，tool_use 与
 * tool_result 同属 tool_use 发生轮）。
 *
 * 保真范围扩充（issue #1146，erix-agent 0.16.0 "Store fidelity requirements"）：
 * roundKey / meta / response 已移出 SUMMARY_FIELDS，随 record_json 原样往返，
 * 故 load() 输出额外在 roundKey、meta、response（含 response.content 的
 * reasoning/tool_use 块与 usage/stopReason）上与拆行前等价。
 *
 * 已知偏离已闭环（issue #1147，erix-agent 0.16.0 契约最后一处缺口）：
 * messages[].meta 现随新列 messages.meta_json（longtext NULL，DDL 已由 Eric 批准）
 * 原样往返——写侧 JSON.stringify、读侧 JSON.parse 后整对象挂回 message.meta，
 * **不做固定键白名单**，故未知键同样保真（契约 "including fields it does not
 * understand"）。meta.source 是引擎保留标记（judge 方向提示轮 = "judge-control"），
 * 宿主不得用它写自己的来源信息。闭环后 projectTranscriptForDisplay 对该类轮
 * 输出 meta.synthetic=true / source="judge-control"（#1146 里是 false），评委的
 * judge-control 排除规则也不再依赖文本前缀启发式。
 * 历史行（本列上线前写入）meta_json 为 NULL：读侧不回填、不报错，也不会挂出空
 * meta 对象；其 synthetic 分类回退上游文本前缀启发式（行为与 #1146 一致）。
 * 已知残留：纯 tool_use/tool_result 消息（无文本内容，按 D2-i 不落 messages 行）
 * 其 meta 无处存放，仍随拆行丢失。
 *
 * 代价说明：response 移出白名单后 record_json 会变大，其中 stopReason/usage 与
 * agent_rounds 的 stop_reason/`usage` 两列重复。两列**有意保留不删**（仍供
 * 查询与排查用），load() 改为 record_json 优先、仅在 record_json 缺 response 时
 * 才用列合成，故重复不影响往返保真。
 *
 * 实现说明：三张表走 sequelize 参数化 raw query，不依赖 models/init-models.js
 * 注册（agent_rounds/chat_tool_call 模型由 T1 生成但未挂进 init-models，
 * models/ 属 T1 禁手改范围）。
 *
 * 能力档位变化（issue #1150，erix-agent 0.17.0 成对可选快路径探针，上游 #157）：
 * 档位从「必需面 {appendRound, load} + 两条探针都不实现」改为**两条探针都实现**
 * （loadByDedupKey / loadMaxRound；成对语义：只实现一条 == 都没实现）。引擎
 * appendUserTurn 据此走点查快路径：先算 dedupKey → loadByDedupKey 命中即返回
 * （loadMaxRound 与 load 都不再调用）；未命中才 loadMaxRound 派生 round → appendRound。
 * **快路径全程不调用 store.load**，直接消掉原先在接收消息事务内的全量 load()。
 * 两条探针全走现成索引，零 DDL：dedup_key 走唯一键 uk_agent_rounds_dedup_key；
 * roundKey 兜底谓词用 JSON_UNQUOTE(JSON_EXTRACT(record_json,'$.roundKey'))，仅扫本会话
 * round 行，代价远小于全量 load，**不为此加列 / 加索引**；loadMaxRound 是
 * idx_agent_rounds_request 上的 MAX(round_no)。探针命中的记录与 load() 对同一轮的输出
 * **逐字段一致**（复用同一个装配函数 assembleRoundRecord，不另写简化装配）。
 * run snapshot / run-state 等其余可选 capability 仍有意不实现。
 *
 * 两条实现决定值得留意（均已在 lib/llm-kit-adapters/README.md 展开）：
 * 1. SQL 用 **OR 并集**（dedup_key 或 record_json.roundKey）只取候选；候选按
 *    `round_no DESC, id DESC` 取最近 N 行（N 默认 {@link DEFAULT_DEDUP_CANDIDATE_LIMIT}，
 *    issue #1166 加的资源上界），翻正后按 load() 的 round_no / id 顺序装配每条候选，
 *    再严格应用上游判据 `recordKey(runId, record) === dedupKey`（#1227 B1 起与写侧
 *    共用同一个入口，见 {@link recordKey}）。这样即使
 *    两字段冲突或 JSON null 与 SQL NULL 语义不同，探针仍与全量路径一致（窗口外的真
 *    命中按“未命中”处理）。上游对此的裁决见 erix-agent #171。
 * 2. **不发明字段**：写入方没给 dedupKey/ts/folded 时列仍补齐（NOT NULL 与历史行行为不变），
 *    但 record_json 里用内部键 __hostSynthesizedColumns 记下“该列值是宿主补的”，读侧据此
 *    不回填；若写入方也提供了同名字段，则封存并还原其原值。
 *    appendRound 同时容忍缺 ts（否则 NOT NULL 列会把可预期的 miss 变成驱动层报错）。
 */

import Utils from "../utils.js";
import { newId } from "../id.js";
import defaultLogger from "../logger.js";
// issue #1282：DATETIME 列写入的唯一口径（UTC 挂钟，与进程 TZ 无关）。
// 本文件所有裸 SQL 写点（agent_transcript_rounds / agent_rounds / chat_tool_calls / messages）
// 的时间参数都必须先过 toDbDatetime()：`SqlString.escape(Date)` 是按**进程本地时区**
// 格式化的，TZ≠UTC 时会与模型 create 的 UTC 口径差整 8 小时。
import { toDbDatetime } from "../db-datetime.js";
// #1227 阶段 3 切片 C2c：`BIT(1)` → 布尔的**唯一**实现（与 transcript-projection.js 共用）。
// 读侧不许依赖连接级 `dialectOptions.typeCast`（lib/db.js 有、scripts/* 的 DB_* 直连没有），
// 否则同一个 store 在不同连接上给出不同结论。
import { bitToBoolean } from "./bit-column.js";

// #1227 阶段 2 切片 B0：折叠**委托上游**（erix-agent 0.29.0 起从包根导出公共 API，
// 见 `node_modules/erix-agent/src/index.js:53`）。宿主侧不再保留第二份实现。
import { foldMessageRows as upstreamFoldMessageRows } from "erix-agent";

// #1227 阶段 2 切片 B2：payload 冲突判据。上游 `src/store/transcript-dedup.js` 是引擎内部
// 模块（包 exports 只有 `.` / `./tools` / `./contract-tests`，深路径 import 抛
// ERR_PACKAGE_PATH_NOT_EXPORTED；包根也没有任何 dedup/fingerprint 符号），故本地复制一份，
// 逐条对照表与「上游改判据时靠契约格翻红兜底」的兜底链路写在那个文件的头注释里。
import {
  DEDUP_CONFLICT_CODE,
  dedupConflictError,
  payloadFingerprint,
} from "./transcript-payload-fingerprint.js";

// issue #1146：roundKey / meta / response 已移出白名单，随 record_json 原样往返
// （erix-agent 0.16.0 禁止用字段白名单重建 RoundRecord）。
const SUMMARY_FIELDS = [
  "round",
  "dedupKey",
  "ts",
  "messages",
  "folded",
  "foldedRoundRange",
];

// 宿主合成字段标记在 record_json 里的内部键（issue #1150）；写入方同名字段会被封存，
// 并在读侧恢复原值，避免私有键吞掉合法字段。
const HOST_SYNTHESIZED_FIELDS_KEY = "__hostSynthesizedColumns";

/**
 * **身份键的唯一入口**（issue #1227 阶段 2 切片 B1）。
 *
 * 写侧（`agent_transcript_rounds.dedup_key` 与 `agent_rounds.dedup_key` 两处 INSERT）与
 * 读侧（`loadByDedupKey` 的 JS 判据）**必须**用同一份判据，否则同一条逻辑记录在写侧与
 * 读侧身份不同。B1 之前写侧是 `dedupKey ?? <runId>:round:<n>`，缺了中间的 `roundKey`
 * 一环，而折叠侧（上游 `message-rows.js#rowKey` = `dedupKey ?? roundKey`）与上游 store
 * 的判据都有它 ⇒ roundKey-only 记录（崩溃重跑时顶层 `round`/`ts` 漂移，二者在上游属
 * volatile）会被写成两行，上游 memory store 同序列只落一行。
 *
 * 判据与上游 `recordKey` **逐字同式**（三个 `??`，连 `String()` 包装都一致）：
 *   `node_modules/erix-agent/src/store/transcript-dedup.js:72-76`
 *   `record?.dedupKey ?? record?.roundKey ?? \`${runId}:round:${record?.round}\``
 * 上游把它放在**引擎内部模块**（该文件头自述「不发公共面」），包 `exports` 只有
 * `.` / `./tools` / `./contract-tests` ⇒ 深路径 import 会抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`
 * （0.29.0 实测），所以只能本地复制这一行；**上游改判据时这里必须同步**。
 * 不要在这里加「更聪明」的分支：空串过滤、trim、大小写归一、给 `roundKey` 单独加非空
 * 判断，都会让写侧与折叠侧/上游重新分叉。
 *
 * 非空字符串校验（保留既有语义，别丢）：本 store 对身份键的既有校验**只有**探针入参那
 * 一处——`loadByDedupKey(runId, dedupKey)` 的 `typeof !== "string" || === ""` 守卫，把
 * 可预期的 miss 变成 `null` 而不是驱动层报错。record 侧的键**不做**非空过滤，与上游
 * `recordKey` 一致（`dedupKey: ""` 在上游同样是一个合法但退化的键）。
 *
 * @param {string} runId
 * @param {any} record
 * @returns {string}
 */
function recordKey(runId, record) {
  return record?.dedupKey
    ?? record?.roundKey
    ?? `${String(runId)}:round:${String(record?.round)}`;
}

/**
 * canonical 表名（issue #1156 Stage A DDL / 决策③′）：引擎面唯一真相。
 */
export const CANONICAL_TABLE = "agent_transcript_rounds";

/** canonical 行 id 随机部分长度：`atr_`(4) + 20 = 24 字符，落在 DDL 的 varchar(32) 内。 */
const CANONICAL_ID_RANDOM_LENGTH = 20;

/**
 * canonical 行 ID：`atr_` 前缀 + Utils.newID（AGENTS.md §3.4 全字符串主键；
 * 前缀已在 docs/design/data-model.md 前缀登记表登记，与 `round_` / `nr_` 同构）。
 *
 * 注：Utils.newID(length) 收的是**长度**而不是前缀（lib/utils.js:46），故前缀按本仓
 * 既有写法拼接（`round_${Utils.newID(16)}`、`nr_${Utils.newID(20)}`）。
 */
export function newCanonicalRoundId() {
  return newId('agent_transcript_round');
}

/**
 * canonical record_json 的**唯一**序列化入口（issue #1156 决策③′）：整份 RoundRecord
 * 原样 stringify —— 不裁字段、不改字段名、不注入宿主私有键（`__hostSynthesizedColumns`
 * 只属于旧展示面 agent_rounds.record_json，写进 canonical 就破坏“原样”）。
 *
 * appendRound 与 scripts/backfill-transcript-canonical.js 必须共用本函数：
 * 两边各写一份序列化必然漂移。
 */
export function buildCanonicalRecordJson(record) {
  return JSON.stringify(record);
}

/**
 * 写一行 canonical：`INSERT IGNORE` = **先到先得、后到忽略**，与旧表 agent_rounds
 * 的幂等语义逐字一致（绝不用 REPLACE / ON DUPLICATE UPDATE 覆盖真相）。
 *
 * 时间列一律应用侧写入（DDL 不写 DEFAULT CURRENT_TIMESTAMP）；首次写入时
 * created_at === updated_at，被 IGNORE 的重复写不动原行任何列。
 *
 * @param {{
 *   sequelize: import("sequelize").Sequelize,
 *   transaction?: import("sequelize").Transaction,
 *   runId: string,
 *   record: object,
 *   dedupKey?: string,
 *   id?: string,
 *   now?: Date,
 * }} params
 * @returns {Promise<string>} 实际执行了 INSERT 的行 id（被 IGNORE 时该 id 未必落库）
 */
export async function insertCanonicalRound({
  sequelize,
  transaction,
  runId,
  record,
  dedupKey,
  id = newCanonicalRoundId(),
  now = new Date(),
}) {
  // 身份键走唯一入口（#1227 B1）。显式 `dedupKey` 入参只留给「必须沿用旧列值」的调用方
  // ——`scripts/backfill-transcript-canonical.js` 回填时传 `agent_rounds.dedup_key`，
  // 保证与旧表逐行同身份、重复跑仍先到先得；其余调用方（appendRound）传入的值也来自
  // 同一个 recordKey()，两处永远同源。
  const key = dedupKey ?? recordKey(runId, record);
  const [result] = await sequelize.query(`
    INSERT IGNORE INTO ${CANONICAL_TABLE}
      (id, request_id, round_no, dedup_key, record_json, created_at, updated_at)
    VALUES
      (:id, :runId, :roundNo, :dedupKey, :recordJson, :createdAt, :updatedAt)
  `, {
    replacements: {
      id,
      runId,
      roundNo: record?.round,
      dedupKey: key,
      recordJson: buildCanonicalRecordJson(record),
      // #1282：created_at / updated_at 是 DATETIME，必须写 UTC 挂钟
      createdAt: toDbDatetime(now),
      updatedAt: toDbDatetime(now),
    },
    ...(transaction ? { transaction } : {}),
  });
  // affectedRows：mysql2 的 ResultSetHeader。INSERT IGNORE 撞唯一键 = 0（被忽略），
  // 真写进去 = 1；回填脚本据此统计“写了多少 / 先到先得忽略了多少”。
  return { id, affectedRows: Number(result?.affectedRows ?? 0) };
}

/**
 * 同身份键已有行的 **payload 判据**（issue #1227 阶段 2 切片 B2）。
 *
 * 背景：`INSERT IGNORE` 的语义是「先到先得、后到静默丢」——同 key 换 payload 时第二次的
 * 正文既不落盘也不报错，宿主与引擎都拿不到信号（上游 #326 事实①）。上游 memory / file
 * 两个内置 store 的裁决是**明确冲突**：抛 `code:"dedup_payload_conflict"`，带 key 与两份
 * payload 指纹，盘上原行一字不改（`src/store/transcript-dedup.js:133` /
 * `:150`；契约格 `同 dedupKey 异 payload 明确报冲突，既不覆盖也不静默丢弃`）。本函数把
 * 宿主 store 拉到同一判据上。
 *
 * ── 拿「已有行」的方式与理由 ────────────────────────────────────────────────────
 * 判据复用 `INSERT IGNORE` 自己的返回值，**不做「先查再写」**：
 *   1. `insertCanonicalRound` 的 `affectedRows === 1` ⇒ 本次真写进去，没有既有行，零额外往返；
 *   2. `affectedRows === 0` ⇒ 撞了唯一键 `uk_atr_dedup_key`，此时**才**回读既有行（见下）。
 * 这样正常路径（每轮一次新写入）比「事务内先 SELECT ... FOR UPDATE 再 INSERT」**少一次
 * 点查、也少一把锁**：后者会对 `uk_atr_dedup_key` 上不存在的键取间隙锁（REPEATABLE READ
 * 下 next-key lock），并发的两个**不同** key 的 appendRound 会因插入意向锁与间隙锁互斥而
 * 可能死锁；而 INSERT IGNORE 的重复键检查天然只锁**已存在的那一条**记录。
 *
 * 回读为什么是 `FOR UPDATE`（锁定读）而不是普通 `SELECT`：并发的同 key 写入里，输的那一方
 * 的 INSERT IGNORE 会**等**赢家的重复键锁，等赢家提交后返回 `affectedRows=0`；但本事务的
 * 一致性快照建立得更早（REPEATABLE READ），普通 SELECT 看不到那条新提交的行 ⇒ 会误判成
 * 「没有既有行」。锁定读绕过快照读最新已提交版本，正好拿到赢家那份 `record_json`。
 * canonical 行是**不可变**的（全仓只有 INSERT IGNORE，没有 UPDATE / REPLACE），所以回读
 * 到的就是事实，不需要额外的写锁保护。
 *
 * 零 DDL：指纹**不落列**——canonical 存着完整 `record_json`，既有行的指纹随时重算。
 *
 * 只认 canonical 一档：`agent_rounds.record_json` 是**有损快照**（剔掉 SUMMARY_FIELDS 并注入
 * `__hostSynthesizedColumns` 宿主标记），拿它算指纹会把任何正常重放都判成冲突。canonical 未
 * 回填的历史行（本仓 `scripts/backfill-transcript-canonical.js` 已全量回填）在此判据下等同
 * 「没有既有行」，行为回到改造前的先到先得——这是一条**已知边界**，见报告遗留风险。
 *
 * @param {{
 *   sequelize: import("sequelize").Sequelize,
 *   transaction: import("sequelize").Transaction,
 *   runId: string,
 *   dedupKey: string,
 *   record: object,
 *   affectedRows: number,
 * }} params
 * @returns {Promise<"inserted"|"identical">}
 * @throws {import("./transcript-payload-fingerprint.js").TranscriptDedupConflictError}
 *   同 key 异 payload（`code === DEDUP_CONFLICT_CODE`）。
 */
async function judgeCanonicalPayloadConflict({
  sequelize,
  transaction,
  runId,
  dedupKey,
  record,
  affectedRows,
}) {
  if (affectedRows !== 0) return "inserted";

  const [existingRows] = await sequelize.query(`
    SELECT record_json FROM ${CANONICAL_TABLE}
    WHERE dedup_key = :dedupKey
    LIMIT 1
    FOR UPDATE
  `, { replacements: { dedupKey }, transaction });
  const existingRecord = parseJsonColumn(existingRows?.[0]?.record_json);

  if (!isRecord(existingRecord)) {
    // 理论上不可达：affectedRows=0 只可能是唯一键冲突，而唯一键命中必然取得到那一行。
    // 但「取不到」绝不能退化成静默丢弃（那正是本切片要消灭的形状），故明确报错。
    const error = new Error(
      `[llm-kit-adapters] canonical 写入被忽略却取不到既有行：` +
        `request_id=${runId}, dedup_key=${dedupKey}`,
    );
    error.code = "ERR_TRANSCRIPT_CANONICAL_INSERT_IGNORED";
    error.request_id = runId;
    error.dedup_key = dedupKey;
    throw error;
  }

  const existingFingerprint = payloadFingerprint(existingRecord);
  const incomingFingerprint = payloadFingerprint(record);
  if (existingFingerprint === incomingFingerprint) return "identical";

  // 既不覆盖（INSERT IGNORE 保证）也不静默丢（这里抛可判定错）：盘上原行保持不动，
  // 事务回滚保证 agent_rounds / messages / chat_tool_calls 一条都不会先写下去。
  throw dedupConflictError({
    runId,
    key: dedupKey,
    existing: existingRecord,
    incoming: record,
    existingFingerprint,
    incomingFingerprint,
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 消息行折叠（erix-agent 0.23.0「一条消息一落盘」，issue #1220；#1227 阶段 2 切片 B0 改为**委托上游**）。
 *
 * 0.23 起引擎写两种行：轮行（`<runId>:engine:round:<n>`，**不带** `messages`，只留元数据）与
 * 消息行（`<runId>:msg:<n>:<seq>`、`kind:"message"`、`seq` 轮内从 0 递增、`messages` 只一条，
 * 且**写在它描述的那次工具执行之前**）。宿主可见形状不能变 ⇒ `load()` 返回前把消息行折回轮行，
 * 于是 `records.flatMap(r => r.messages ?? [])` 仍是模型当时看到的序列（引擎
 * `resume-manager#restoreResume` 重建上下文的唯一口径）。
 *
 * ── 为什么这里**没有**本地实现了（#1227 B0）────────────────────────────────────────────
 * 0.23 时上游**未从包入口导出**折叠函数（包 `exports` 只放 `.` / `./tools` / `./contract-tests`，
 * 深路径 import 会 ERR_PACKAGE_PATH_NOT_EXPORTED），故本文件曾自实现一份等价折叠（issue #1220）。
 * erix-agent 0.29.0 起上游把折叠提升为**公共 API**并从包根导出（`node_modules/erix-agent/src/index.js:53`
 * `export { foldMessageRows } from "./store/message-rows.js"`，实现见
 * `node_modules/erix-agent/src/store/message-rows.js:152`），于是本地副本按 #1227 的裁决**删除**：
 * 两份实现并存就是「各走各的」静默漂移的温床——本地那份恰恰缺了上游 issue #401 R3 / #439 的
 * 「载体已带这一轮的正文 ⇒ 该轮跳过」守卫（`message-rows.js:201-213`），后果是宿主「两份都留」
 * （折好的载体 + 原始消息行）时同一轮正文被折第二遍（实测 4 条 vs 3 条，见上游契约格
 * `折叠守卫——宿主「两份都留」时正文不得翻倍`）。上游实现自带该守卫，且对逐条 `ts` 是盲的
 *（比较两侧都剥掉信封 `ts`，`withoutJournalTs`，`message-rows.js:319`）。
 *
 * ── 与本地旧副本的口径差异（**均为本地旧副本偏离上游之处**，逐条列出以免"看起来等价"）────
 * 1. **载体自带正文时**：本地旧副本按消息逐条做「正文签名去重」（`JSON.stringify` 后比较），
 *    上游按**整轮**比较（折出来的结果与载体现有正文深比较相等才整轮跳过，否则**取并集**追加）。
 *    逐条签名去重在"载体里是折好的聚合消息、消息行里是未合并的分片"时判不出重复——这正是
 *    #401 R3 那格红的成因（分片行既没被认成已折过，又因为 `partOf` 拼到了副本上而没进载体，
 *    最终自己作为第 4 条消息留在正文里）。
 * 2. **同一轮内正文相同的两条消息**：本地旧副本按内容签名去重（会把「同一句话说了两遍」的两条
 *    逻辑消息吞成一条 ⇒ **静默丢正文**），上游不去重（正文相同不是身份相同）。
 * 3. **同 `dedupKey` 的重复行**：本地旧副本在折叠层再做一次行级去重。写侧 `agent_rounds` /
 *    `agent_transcript_rounds` 的 `dedup_key` 都是唯一键（`INSERT IGNORE` 先到先得），这种形状
 *    在库里落不出来；而在折叠层静默丢一行，恰好会把「同 key 异 payload」的冲突行（B1/B2 的靶子，
 *    见上游契约格 `同 dedupKey 异 payload 明确报冲突`）藏起来。故**不**在宿主侧补这层去重。
 * 4. **一行多条消息**：本地旧副本只取 `messages[0]`（写侧实测一行一条），上游把该行 `messages`
 *    全量拼入。上游口径更保真，故照抄上游。
 * 5. **载体自带正文且与折出来的结果不等**：两边都取并集（旧注释里"上游覆盖"的说法对 0.29 不成立，
 *    `message-rows.js:224` 是 `[...(record.messages ?? []), ...messages]`）；touwaka legacy 档里
 *    宿主预写的用户行就是该轮第一条载体且带着用户问题，靠这条并集语义保住。
 * round 0 种子轮的 key 以 `:seed` 结尾、不是载体，因此初始上下文既不会被覆盖也不会被拼两遍。
 *
 * 调用形状逐字相同：入参是 `load()` 级别的**原样行**（追加序），出参是折叠后的行；无消息行时返回
 * **入参本身**（同引用，老账本零改写）。故这里是一条**零参数变换的别名**，不加包装层——
 * 包装层只会给"两份实现"留后门。
 */
export const foldMessageRows = upstreamFoldMessageRows;

/**
 * **按码点**截断，不把多字节字符截成半个（上游 v0.54.0 #447 `text-control.ts#truncateMultisafe` 同式）。
 * 为什么不是 `slice`：`String.prototype.slice` 走 UTF-16 code unit ⇒ 一个 emoji（代理对）会被腰斩，
 * 留下**孤立代理项**；它是 JSON / `Utf8JsonWriter` / utf8mb4 列的非法值，轻则丢字符、重则整条记录写不进去
 *（上游的踩坑现场就是「provider 把工具输出截在半个多字节字符上 ⇒ 整条记录写不进去」）。
 * 口径：`max <= 0` ⇒ 空串；不超长 ⇒ 原串（不凭空加省略号）；超长 ⇒ 截到 `max` 码点，
 * 末尾若是代理对高半边再剔 1，然后补一个 `…`（省略号**不**计入 `max`，与上游同口径）。
 * 上游在能 `import("node:util")` 时用 `Intl.Segmenter` 按字素簇切；本副本不赌运行时环境，固定按码点
 *（码点是孤立代理项的**充分**防线，字素簇只是更体面）。
 */
export function truncateMultisafe(value, max) {
  const str = String(value ?? "");
  const limit = Number(max);
  if (str === "" || !Number.isFinite(limit) || limit <= 0) return "";
  const codePoints = Array.from(str);
  if (codePoints.length <= limit) return str;
  const cut = codePoints.slice(0, Math.floor(limit));
  if (/^[\uD800-\uDBFF]$/.test(cut[cut.length - 1] ?? "")) cut.pop(); // 代理对高半边被切开 ⇒ 剔掉
  return `${cut.join("")}…`;
}

function parseJsonColumn(value) {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return JSON.parse(value);
  return value;
}

function jsonOrNull(value) {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

function durationMsOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function contentBlocksOf(message) {
  if (Array.isArray(message?.content)) return message.content;
  if (typeof message?.content === "string") {
    return [{ type: "text", text: message.content }];
  }
  return [];
}

// 兼容现有 saveUserMessage 的 multimodal 存储形态：
// content = JSON.stringify({ type: 'multimodal', content: [...] })
function isMultimodalEnvelope(text) {
  if (typeof text !== "string" || !text.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) && parsed.type === "multimodal" && Array.isArray(parsed.content);
  } catch {
    return false;
  }
}

/**
 * 把一条 canonical message 的非工具内容映射为 messages 行字段（D2-i）。
 * 返回 null 表示整行无内容（纯 tool_use / tool_result 消息），不插行。
 *
 * **#1227 阶段 3 C1 起导出**（原名 `messageRowFor`）：投影对账器必须用同一份
 * 「canonical message → messages 行」映射重建“应有投影”，否则“正文不一致”这类差异
 * 就是拿第二份实现去比第一份实现。导出只是改名 + 加 `export`，函数体与调用点逐字未改
 * （唯一调用点 appendRound 已同步改名为 `projectMessageRow`）。
 *
 * @param {object} message canonical message（`{role, content, meta?}`）
 * @param {number} sequenceNo 该行 `messages` 数组内的下标（写侧即行内序号）
 * @param {string} roundId 对应 `agent_rounds.id`
 * @param {string} runId request_id
 * @param {{topic_id?: string, user_id?: string, expert_id?: string}} [requestContext]
 * @param {Date} createdAt 写入时刻（写侧取 record.ts）
 * @returns {object|null} messages 行字段；null = 该消息不落 messages 行
 */
export function projectMessageRow(message, sequenceNo, roundId, runId, requestContext, createdAt) {
  const textParts = [];
  const reasoningParts = [];
  let multimodalBlocks = null;

  for (const block of contentBlocksOf(message)) {
    if (!isRecord(block)) continue;
    if (block.type === "text") {
      textParts.push(String(block.text ?? ""));
    } else if (block.type === "reasoning") {
      reasoningParts.push(String(block.text ?? block.reasoning ?? ""));
    } else if (block.type === "image" || block.type === "multimodal") {
      multimodalBlocks = multimodalBlocks ?? [];
      if (block.type === "multimodal" && Array.isArray(block.content)) {
        multimodalBlocks.push(...block.content);
      } else {
        multimodalBlocks.push(block);
      }
    }
    // tool_use / tool_result 块不进 messages 行（进 chat_tool_calls）
  }

  const text = textParts.join("");
  const reasoning = reasoningParts.join("\n");

  let content = null;
  if (multimodalBlocks !== null) {
    content = text
      ? JSON.stringify({ type: "multimodal", content: [{ type: "text", text }, ...multimodalBlocks] })
      : JSON.stringify({ type: "multimodal", content: multimodalBlocks });
  } else if (text) {
    content = text;
  }

  if (content === null) {
    // 只有 reasoning 块（思考模型空文本轮）的 assistant 消息：messages.content 是
    // NOT NULL，写 null 会报 "Column 'content' cannot be null" → appendRound 抛
    // persistence_failed 终止整个 run（真机缺陷）。此处落空串满足约束且不改 DDL/
    // models；内容全空（既无文本也无 reasoning）才整行跳过。
    if (!reasoning) return null;
    content = "";
  }

  return {
    id: newId('chat_message'),
    requestId: runId,
    topicId: requestContext?.topic_id ?? null,
    userId: requestContext?.user_id ?? null,
    expertId: requestContext?.expert_id ?? null,
    role: message.role,
    content,
    reasoningContent: reasoning || null,
    roundId,
    sequenceNo,
    createdAt,
    // issue #1147：message.meta 原样 JSON 落库（含引擎保留键 source 与宿主未知键），
    // 无 meta 时写 NULL。不做键过滤、也不要求必须是对象——上游契约禁止按白名单
    // 重建 message，任何已定义的 meta 值都必须能原样回来。
    metaJson: message.meta === undefined || message.meta === null
      ? null
      : JSON.stringify(message.meta),
  };
}

/**
 * meta_json 列还原为 message.meta（issue #1147）。
 * 解析结果整值原样返回，不做键白名单；NULL / 空串 / JSON null / 解析失败视为
 * 无 meta（返回 undefined），故历史行既不报错也不会挂出空 meta 对象。
 */
function parseMetaColumn(value) {
  if (value === null || value === undefined || value === "") return undefined;
  let parsed;
  try {
    parsed = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    return undefined;
  }
  return parsed === null ? undefined : parsed;
}

/** messages 行还原为 canonical message（content 数组 + 尾部 reasoning 块 + meta）。 */
function canonicalFromRow(row) {
  const blocks = [];
  if (row.content) {
    if (isMultimodalEnvelope(row.content)) {
      blocks.push(...JSON.parse(row.content).content);
    } else {
      blocks.push({ type: "text", text: row.content });
    }
  }
  if (row.reasoning_content) {
    blocks.push({ type: "reasoning", text: row.reasoning_content });
  }
  if (blocks.length === 0) return null;
  const meta = parseMetaColumn(row.meta_json);
  return meta === undefined
    ? { role: row.role, content: blocks }
    : { role: row.role, content: blocks, meta };
}

/**
 * 读侧模式开关（issue #1156 Stage C）：`ERIX_TRANSCRIPT_READ_MODE`。
 *
 * - `new`（**默认**）：以 canonical `agent_transcript_rounds.record_json` 为真相（整份 RoundRecord
 *   原样往返，#1156 决策③′），不再从展示面拆行重组。
 * - `legacy`：现网读法——`agent_rounds` + `messages` / `chat_tool_calls` 展示面装配
 *   （assembleRoundRecord）。**一行语义都没改**：legacy 分支就是 Stage B 之前的
 *   那三段 SQL + 同一个装配函数，只是被包了一层分支入口。
 *
 * 默认已切到 `new`（Eric 已批准）；要回退到 `legacy`，设置
 * `ERIX_TRANSCRIPT_READ_MODE=legacy` 并重启。
 *
 * 未知取值：**回落到当前默认档**（目前是 `new`）并打一条结构化告警（不静默、不抛错、
 * 不崩）；同一取值只告一次，避免高频读把日志刷满。
 */
export const TRANSCRIPT_READ_MODE_ENV = "ERIX_TRANSCRIPT_READ_MODE";
export const TRANSCRIPT_READ_MODE_LEGACY = "legacy";
export const TRANSCRIPT_READ_MODE_NEW = "new";
/** 默认读模式；未配置或未知取值均回落到当前默认档。 */
export const DEFAULT_TRANSCRIPT_READ_MODE = TRANSCRIPT_READ_MODE_NEW;

const knownReadModes = new Set([TRANSCRIPT_READ_MODE_LEGACY, TRANSCRIPT_READ_MODE_NEW]);
const warnedUnknownReadModeValues = new Set();

/**
 * 读模式的**唯一**解析入口（三个读方法都走它，不在各自里重新发明取值规则）。
 * 每次调用重新读环境变量（与 resolveDedupCandidateLimit 同构）：测试不需重启进程
 * 就能改模式，也避开模块加载时机导致环境变量未生效。
 *
 * @param {{ logger?: {warn?: (msg: string, meta?: object) => void} }} [options]
 * @returns {"legacy"|"new"}
 */
export function resolveTranscriptReadMode({ logger = defaultLogger } = {}) {
  const raw = process.env[TRANSCRIPT_READ_MODE_ENV];
  if (raw === undefined || String(raw).trim() === "") return DEFAULT_TRANSCRIPT_READ_MODE;
  const normalized = String(raw).trim().toLowerCase();
  if (knownReadModes.has(normalized)) return normalized;
  if (!warnedUnknownReadModeValues.has(normalized)) {
    warnedUnknownReadModeValues.add(normalized);
    try {
      logger?.warn?.(
        `[llm-kit-adapters] ${TRANSCRIPT_READ_MODE_ENV} 取值未知，已回落到当前默认档 ${DEFAULT_TRANSCRIPT_READ_MODE}`,
        {
          event: "transcript_read_mode_unknown",
          configured_value: String(raw),
          effective_read_mode: DEFAULT_TRANSCRIPT_READ_MODE,
        },
      );
    } catch {
      // 与孤儿行告警同规则：日志实现抛错不许带倒读路径
    }
  }
  return DEFAULT_TRANSCRIPT_READ_MODE;
}

/**
 * 创建 MariaDB-backed TranscriptStore（三层拆行，issue #1134）。
 *
 * issue #1156 Stage B 写入侧改造（不动读路径）：
 * - **一轮的全部写入包进单事务**：agent_rounds（展示面）+ chat_tool_calls（展示面）
 *   + messages（展示面）+ agent_transcript_rounds（canonical 真相）。这消除中途失败 /
 *   crash 型孤儿；同 dedup_key 并发竞态则由 agent_rounds 写入后的 fail-fast 守卫拦截。
 * - canonical 行与旧表同幂等语义：dedup_key 撞键时先到先得、后到忽略（INSERT IGNORE）。
 *   **#1227 阶段 2 切片 B2 起加一道 payload 判据**：撞键后回读既有 canonical 行、按上游
 *   `payloadFingerprint` 算指纹——同 payload ⇒ 幂等 no-op（行为不变）；异 payload ⇒ 抛
 *   `code:"dedup_payload_conflict"`（带 key / 两份指纹 / differingFields）并回滚整个事务，
 *   既不覆盖也不静默丢。判据先于任何投影写（canonical-first），故 agent_rounds /
 *   messages / chat_tool_calls 不会与 canonical 分叉。详见
 *   {@link judgeCanonicalPayloadConflict} 与 `./transcript-payload-fingerprint.js`。
 * - load() 对孤儿 chat_tool_calls 行（round_id 找不到宿主轮）多打一条结构化告警；
 *   处置是**丢弃**，与基点 26a5df7 零语义差异（Stage C 修正，见 load() 内注释）。
 *
 * @param {{
 *   db: {sequelize: import("sequelize").Sequelize},
 *   requestContext?: {request_id?: string, topic_id?: string, user_id: string, expert_id?: string},
 *   logger?: {warn?: (message: string, meta?: object) => void},
 * }} options
 *   logger 默认用项目单例 lib/logger.js（**不是 console.log**）；测试可注入捕获桩。
 * @returns {{ appendRound: (runId:string, record:object) => Promise<void>, load: (runId:string) => Promise<object[]> }}
 */
export function createTouwakaTranscriptStore({ db, requestContext, logger = defaultLogger } = {}) {
  if (!db?.sequelize) throw new Error("[llm-kit-adapters] db 实例必填");

  const { sequelize } = db;
  const log = logger ?? defaultLogger;
  // 读模式解析收在一处（#1156 Stage C）：三个读方法共用同一个解析结果与同一个告警出口。
  const readMode = () => resolveTranscriptReadMode({ logger: log });

  /**
   * legacy 档的一次全量装配（#1227 阶段 3 切片 C2 抽出）：取行 + 孤儿告警 + 形状分流装配
   * 收在**一处**，`load()` 直接调它，投影探针走同一份 `loadLegacyRawRows()` +
   * `buildLegacyRoundRecords()`，不另写第二份装配。
   *
   * 取行 + 孤儿处置与 Stage B/C 逐字一致（见下方逐段注释），只把最后的“逐行装配”
   * 换成 {@link buildLegacyRoundRecords} 的**按形状分流**。
   *
   * 注：`loadByDedupKey()` 的 legacy 档**有意不做形状分流**——它是对**原始行**的点查探针
   * （上游口径：`loadByDedupKey` / `loadMaxRound` 不折叠，`appendUserTurn` 快路径要的正是
   * “这条 key 在不在”），折成轮记录会让 `…:msg:<n>:<seq>` 这些**确实存在**的 key 变成
   * 未命中，反而与 `new` 档的探针语义分叉。`load()` 才是“宿主可见形状”那一侧。
   *
   * @param {string} runId
   * @returns {Promise<object[]>}
   */
  async function loadLegacyRounds(runId) {
    const { rounds, messageRows, toolRows, orphanToolRows } = await loadLegacyRawRows({ sequelize, runId });
    if (orphanToolRows.length > 0) {
      warnOrphanToolRows({ logger: log, runId, orphanRows: orphanToolRows });
    }
    if (rounds.length === 0) return [];
    // 0.23.0：legacy 档同样会收到消息行（各自成一行 agent_rounds）。**#1227 C2 起按形状
    // 分流**（见 {@link buildLegacyRoundRecords}）：有消息行的请求让载体行当轮宿主，
    // 老账本请求保持逐行装配。判据在函数内**每请求一次**，不逐行判。
    return buildLegacyRoundRecords({ rounds, messageRows, toolRows });
  }

  return {
    /**
     * 单事务写入（issue #1156 Stage B）：下面四段写句共用同一个 tx，任一条失败
     * 整体回滚，不会出现“agent_rounds 有行但 chat_tool_calls / canonical 缺行”的孤儿态。
     */
    async appendRound(runId, record) {
      if (!isRecord(record)) {
        throw new Error("[llm-kit-adapters] appendRound record 必须为对象");
      }
      // issue #1323（对齐上游 0.32 #811 的写侧轮号契约）：`record.round` 必须是安全整数。
      // 不合法就**当场抛**（TypeError），不静默跳过、不自己补一个轮号——否则 round_no 列会拿到
      // null / 浮点 / 字符串，到驱动层才报一个认不出调用方的错，或者退化成一条错轮号的行。
      if (!Number.isSafeInteger(record.round)) {
        throw new TypeError(
          "[llm-kit-adapters] appendRound 的 record.round 必须是安全整数"
          + `（收到 ${JSON.stringify(record.round)}，类型 ${typeof record.round}；`
          + `runId=${String(runId)}，行 key=${String(recordKey(runId, record))}）`,
        );
      }
      // 写侧身份键的唯一计算点（#1227 B1）：下面 agent_rounds 与 canonical 两处 INSERT
      // 共用同一个值，判据见 recordKey() 注释（与上游 transcript-dedup.js#recordKey 同式）。
      const dedupKey = recordKey(runId, record);

      await sequelize.transaction(async (tx) => {
      // 0. **canonical 优先**（#1227 阶段 2 切片 B2）：payload 冲突判据必须在**任何投影写
      // 之前**跑完。canonical 是引擎面唯一真相，先落它 → 撞键时回读比对指纹 → 异 payload
      // 当场抛 `dedup_payload_conflict` 并回滚，于是 agent_rounds / messages /
      // chat_tool_calls 一条都不会与 canonical 分叉（改造前 agent_rounds 先写、冲突判据
      // 根本不存在，后到的异 payload 在投影面上还能覆盖 chat_tool_calls.result_json）。
      // 同 payload ⇒ "identical"（幂等 no-op，与改造前的 INSERT IGNORE 行为逐字一致，
      // 下面的投影写照旧跑，它们本身也是幂等的）。
      const canonicalInsert = await insertCanonicalRound({
        sequelize, transaction: tx, runId, record, dedupKey,
      });
      await judgeCanonicalPayloadConflict({
        sequelize,
        transaction: tx,
        runId,
        dedupKey,
        record,
        affectedRows: canonicalInsert.affectedRows,
      });

      // 幂等复用 round_id：重复调用（persist 重试/dedup_key 撞车）时若
      // agent_rounds 已落，复用其 id；若未命中则生成新 id，并由后续 INSERT IGNORE
      // 的 affectedRows 守卫拦截并发事务已抢先占用 dedup_key 的情况。
      const [existingRounds] = await sequelize.query(
        "SELECT id FROM agent_rounds WHERE dedup_key = :dedupKey LIMIT 1",
        { replacements: { dedupKey }, transaction: tx },
      );
      const roundId = existingRounds[0]?.id ?? newId('agent_round');
      const createdAt = (() => {
        const parsed = new Date(record.ts);
        return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
      })();
      // 上游契约把 ts 归入 RoundRecord 必需字段，但 fixture / 第三方写入方并不总是给
      // （官方 transcriptStoreContract 的 “同轮保序” / roundKey 兑底记录就没带）。
      // agent_rounds.ts 是 NOT NULL，直接把 undefined 交给替换参数会装出驱动层的
      // "Named replacement :ts has no entry"，而非可读错误；与 createdAt 一样退到 now。
      const tsValue = typeof record.ts === "string" && record.ts !== ""
        ? record.ts
        : createdAt.toISOString();
      // 字段发明防止（issue #1150）：上面三个字段本来不存在于传入的 record 里，
      // 但列是 NOT NULL / load() 会回填，于是 load() 会“发明”写入方没给的字段，
      // 破坏 “拆行前 RoundRecord ≡ load() 输出” 的逐字段等价（官方契约对整 record
      // 做 deepStrictEqual，多一个 folded:false 就挂）。dedupKey 与 ts 的 nullish 条件一致；
      // 列值仍可补，但读回时还原写入方显式提供的 null。record_json 标记列值由宿主合成。
      // #1227 阶段 3 C1：快照推导抽成 buildAgentRoundRecordSnapshot()（新导出，纯函数、
      // 行为逐字不变），投影对账器/重建器复用同一份实现，杜绝「第二份投影形状」。
      const { recordSnapshot } = buildAgentRoundRecordSnapshot(record);

      // 1. agent_rounds（dedup_key 唯一键 + INSERT IGNORE 幂等）
      // round 0 是 erix 的种子记录（resume-manager.js：初始上下文入档），其 messages
      // 是完整初始上下文而非本轮新增——下方跳过拆行，故 record_json 必须保留 messages
      // 全量，否则 load() 还原不出种子轮（ADR-002 档案完整性 / resume 的 taskBriefSource）。
      const isSeedRound = record.round === 0;
      const [roundInsertResult] = await sequelize.query(`
        INSERT IGNORE INTO agent_rounds
          (id, request_id, round_no, dedup_key, stop_reason, \`usage\`, latency_ms,
           folded, folded_range, record_json, ts, created_at)
        VALUES
          (:id, :runId, :roundNo, :dedupKey, :stopReason, :usage, NULL,
           :folded, :foldedRange, :recordJson, :ts, :now)
      `, {
        transaction: tx,
        replacements: {
          id: roundId,
          runId,
          roundNo: record.round,
          dedupKey,
          stopReason: record.response?.stopReason ?? null,
          usage: jsonOrNull(record.response?.usage),
          folded: Boolean(record.folded ?? false),
          foldedRange: jsonOrNull(record.foldedRoundRange),
          recordJson: jsonOrNull(recordSnapshot),
          ts: tsValue,
          // #1282：agent_rounds.created_at 是 DATETIME ⇒ UTC 挂钟
          now: toDbDatetime(new Date()),
        },
      });
      if (roundInsertResult?.affectedRows === 0 && !existingRounds[0]) {
        const error = new Error(
          `[llm-kit-adapters] agent_rounds dedup_key 并发竞态，已拒绝写入：` +
            `request_id=${runId}, dedup_key=${dedupKey}, expected_round_id=${roundId}`,
        );
        error.code = "ERR_TRANSCRIPT_DEDUP_RACE";
        error.request_id = runId;
        error.dedup_key = dedupKey;
        error.expected_round_id = roundId;
        throw error;
      }

      // 1b. （#1156 canonical 真相的写入已提前到步骤 0：#1227 B2 要求冲突判据先于任何投影写。）

      // 2 + 3. record.messages 拆行：非工具内容 → messages；tool_use/tool_result → chat_tool_calls
      // round 0 种子轮整轮跳过拆行：其 messages 是完整初始上下文（系统技能提示 +
      // 之前所有历史对话，见 erix resume-manager 种子写入），历史消息与工具调用
      // 早已在 messages/chat_tool_calls 里；照常拆行会让每跑一次 run 就多出一整套
      // 历史副本（前端重复显示 + 存储暴涨，真机缺陷）。
      if (!isSeedRound) {
        const messageRows = [];
        for (const [index, message] of (record.messages ?? []).entries()) {
          if (!isRecord(message)) continue;
          const row = projectMessageRow(
            message, index, roundId, runId, requestContext, createdAt,
          );
          if (row) messageRows.push(row);

          for (const block of contentBlocksOf(message)) {
            if (!isRecord(block)) continue;
            if (block.type === "tool_use") {
              // 先写先赢：同 tool_use_id 重复到达不覆盖首轮数据
              await sequelize.query(`
                INSERT INTO chat_tool_calls
                  (tool_use_id, request_id, round_id, name, input_json, result_json, is_error, duration_ms, created_at)
                VALUES
                  (:toolUseId, :runId, :roundId, :name, :inputJson, NULL, b'0', NULL, :now)
                ON DUPLICATE KEY UPDATE
                  name = IF(name = '', VALUES(name), name),
                  input_json = IF(input_json IS NULL, VALUES(input_json), input_json)
              `, {
                transaction: tx,
                replacements: {
                  toolUseId: String(block.id),
                  runId,
                  roundId,
                  name: String(block.name ?? ""),
                  inputJson: jsonOrNull(block.input),
                  // #1282：chat_tool_calls.created_at 是 DATETIME ⇒ UTC 挂钟
                  now: toDbDatetime(new Date()),
                },
              });
            } else if (block.type === "tool_result") {
              // 正身原样存 canonical content（JSON 序列化满足 json_valid CHECK）；
              // round_id 保持 tool_use 发生轮不动；容忍乱序先 INSERT 后 UPDATE。
              // #1212 / erix-agent 0.20（上游 #285）：耗时是引擎事实 erix.durationMs（在
              // executor settle 时刻捕获）；顶层 duration 已在 0.20 停写，只对升级前落盘的
              // 旧记录保留一代回退。缺失 = 未知（judge 拦截 / unsafe 中断重放 / 未 settle
              // 就中止都没有该字段），绝不折算成 0。
              //
              // 为什么这里保留「后到覆盖」而 canonical 是「先到先得」（#1227 B2 裁决）：
              // 这层 UPSERT 原本是**同一轮内 tool_use / tool_result 乱序到达**的落地机制
              // （先到的 tool_use 行 result_json=NULL，结果到达时补齐），不是跨 payload 的
              // 覆盖通道。B2 之后，"同 key 异 payload" 已在步骤 0 被拒并回滚，能走到这里的
              // 记录必然与 canonical 里那份 payload 指纹相同 ⇒ 覆盖写入的值与已有值逐字节
              // 相同，语义上是幂等 no-op，不可能让投影面与 canonical 分叉。
              // 残留边界（非本切片引入）：**不同** dedupKey 的两轮若携带同一个 tool_use_id，
              // 后一轮的结果仍会覆盖前一轮——那是跨轮 tool 重放，属引擎侧事实，不归身份键判据。
              await sequelize.query(`
                INSERT INTO chat_tool_calls
                  (tool_use_id, request_id, round_id, name, input_json, result_json, is_error, duration_ms, created_at)
                VALUES
                  (:toolUseId, :runId, :roundId, '', NULL, :resultJson, :isError, :duration, :now)
                ON DUPLICATE KEY UPDATE
                  result_json = VALUES(result_json),
                  is_error = VALUES(is_error),
                  duration_ms = COALESCE(VALUES(duration_ms), duration_ms)
              `, {
                transaction: tx,
                replacements: {
                  toolUseId: String(block.tool_use_id),
                  runId,
                  roundId,
                  resultJson: JSON.stringify(block.content ?? null),
                  isError: Boolean(block.is_error),
                  duration: durationMsOrNull(block.erix?.durationMs ?? block.duration),
                  // #1282：chat_tool_calls.created_at 是 DATETIME ⇒ UTC 挂钟
                  now: toDbDatetime(new Date()),
                },
              });
            }
          }
        }
        for (const row of messageRows) {
          // uk_messages_round_seq 撞键时幂等跳过，保留首轮行（先写先赢）
          await sequelize.query(`
            INSERT INTO messages
              (id, request_id, topic_id, user_id, expert_id, role, content,
               reasoning_content, round_id, sequence_no, created_at, meta_json)
            VALUES
              (:id, :requestId, :topicId, :userId, :expertId, :role, :content,
               :reasoningContent, :roundId, :sequenceNo, :createdAt, :metaJson)
            ON DUPLICATE KEY UPDATE id = id
          `, {
            // #1282：messages.created_at 是 DATETIME ⇒ UTC 挂钟。
            // projectMessageRow() 保持纯函数、仍返回 Date（投影对账器拿它做形状比对），
            // 只在**落库这一步**换口径。
            replacements: { ...row, createdAt: toDbDatetime(row.createdAt) },
            transaction: tx,
          });
        }
      }
      });
    },

    async load(runId) {
      // #1156 Stage C：`new` 档以 canonical 为真相；显式 `legacy` 走下面原路径，语义一字未改。
      if (readMode() === TRANSCRIPT_READ_MODE_NEW) {
        // 0.23.0：canonical 里现在是「轮行 + 消息行」两种行，返回前折回每轮一条（issue #1220）。
        return foldMessageRows(await loadCanonicalRounds({ sequelize, runId }));
      }
      // legacy 档：#1227 C2 起**按形状分流**（老账本逐行装配 / 0.23 载体行当轮宿主），
      // 装配与孤儿告警都收在 loadLegacyRounds() 里（投影探针复用同一份取行 + 装配）。
      return loadLegacyRounds(runId);
    },

    /**
     * 成对可选快路径探针之一（issue #1150 / erix-agent 0.17.0 / 上游 #157）。
     *
     * 谓词严格等于全量路径对 load() 结果施加的判据（#1227 B1 起与写侧共用同一个
     * `recordKey(runId, record)`：`dedupKey ?? roundKey ?? <runId>:round:<n>`，与上游
     * `transcript-dedup.js#recordKey` 同式）。SQL OR 仅用于取候选，不能
     * 决定命中（dedupKey 与 roundKey 可能冲突）；按 load() 顺序装配后在 JS 逐条应用同一
     * 判据。dedup_key 主支路可用唯一键，roundKey 候选支路扫描本会话 round 行（#1146 起
     * roundKey 只存在于 record_json），不新增列 / 索引。
     *
     * 候选上界（issue #1166）：SQL 取候选按 `round_no DESC, id DESC` 取最近 N 行（默认
     * {@link DEFAULT_DEDUP_CANDIDATE_LIMIT}，可用环境变量覆盖），取回后**仍走原 JS 判据**。
     * 上面那个 OR 的 roundKey 支路谓词在 record_json 上，无索引可用，原本代价是
     * 「本会话全量 round 行 + 每条一次 assembleRoundRecord + 子行 IN(...)」；在 #1166 之前
     * 专家级 max_tool_rounds 无服务端校验（巨大值可直接落库），会话轮数能远超约定上限，
     * 于是写事务内的这个快路径探针会把候选集扫成线性于会话长度的集合——探针存在的本意
     * （消掉写事务内全量 load()）当场失效。上界只限“取多少候选”，不改判据。
     *
     * 为什么不能 `LIMIT 1`：OR 取出的候选里允许有“伪候选”——典型是 appendUserTurn 预写的
     * 同轮行 / roundKey 与别人 dedupKey 碰撞的行，它们的 dedupKey 已定义且 != 探针键，按
     * 上游 `??` 判据必须 miss；真正的命中行完全可能在更早的 round。`LIMIT 1` 只留最新
     * 那一条候选，一旦它是伪候选就把真命中截掉了（快路径 miss → 引擎回退写新行 →
     * 幂等失效、用户轮重复落盘）。取最近 N 条后按 load() 顺序装配，与全量路径同序。
     *
     * 超出窗口时的语义（行为契约，勿改）：真命中落在窗口外时探针返回与今天完全一致的
     * “未命中”结果 `null`（不抛错、不放宽判据）；引擎据此回退到 appendRound 分支。
     * 默认窗口远高于 max_tool_rounds 的 1–50 约定上限（见常量注释），正常运行不会越界。
     *
     * @returns {Promise<object|null>} 命中返回**完整**存储记录（与 load() 对同一轮的
     *   输出逐字段一致，复用 assembleRoundRecord）；未命中返回 null（不抛错）。
     */
    async loadByDedupKey(runId, dedupKey) {
      // 入参守卫：引擎传进来的永远是字符串，但 undefined 会被 sequelize 当成「替换参数缺位」
      // 抛驱动层错误（而不是「未命中」），把可预期的 miss 变成看不懂的 store bug。
      if (typeof runId !== "string" || runId === "") return null;
      if (typeof dedupKey !== "string" || dedupKey === "") return null;
      // 候选窗口 / 判据的语义与 legacy 逐条对齐（#1150 + #1166），只是取行与装配换成 canonical：
      // 见 loadCanonicalCandidateRounds 注释。
      if (readMode() === TRANSCRIPT_READ_MODE_NEW) {
        return loadCanonicalByDedupKey({ sequelize, runId, dedupKey });
      }
      // OR 仅构造候选集；实际谓词必须在 assembleRoundRecord() 后按上游 ?? 语义判断。
      // JSON 路径是字面量常量，外部值全部走 replacements；候选数上界见上方注释。
      // 取的是最近 N 条候选，因此倒序取回后必须翻正，装配与判据才与 load() 同序。
      const candidateLimit = resolveDedupCandidateLimit();
      const [recentCandidates] = await sequelize.query(ROUND_COLUMNS_SQL + `
        WHERE request_id = :runId
          AND (dedup_key = :dedupKey
               OR JSON_UNQUOTE(JSON_EXTRACT(record_json, '$.roundKey')) = :dedupKey)
        ORDER BY round_no DESC, id DESC
        LIMIT :candidateLimit
      `, { replacements: { runId, dedupKey, candidateLimit } });
      const rounds = recentCandidates.slice().reverse();
      if (rounds.length === 0) return null;

      // 批量取候选轮的子行，与 load() 使用相同排序；按候选顺序逐条装配并执行完整路径判据。
      const roundIds = rounds.map((round) => round.id);
      const [messageRows, toolRows] = await Promise.all([
        sequelize.query(`
          SELECT id, role, content, reasoning_content, round_id, sequence_no, meta_json
          FROM messages
          WHERE round_id IN (:roundIds)
          ORDER BY round_id ASC, sequence_no ASC
        `, { replacements: { roundIds } }),
        sequelize.query(`
          SELECT tool_use_id, round_id, name, input_json, result_json, is_error, duration_ms, created_at
          FROM chat_tool_calls
          WHERE round_id IN (:roundIds)
          ORDER BY round_id ASC, created_at ASC, tool_use_id ASC
        `, { replacements: { roundIds } }),
      ]);
      for (const round of rounds) {
        const record = assembleRoundRecord(
          round,
          messageRows[0].filter((row) => row.round_id === round.id),
          toolRows[0].filter((row) => row.round_id === round.id),
        );
        if (recordKey(runId, record) === dedupKey) return record;
      }
      return null;
    },

    /**
     * 成对可选快路径探针之二（issue #1150）：等价于对 load() 结果取
     * `Math.max(0, …Number.isSafeInteger(record.round) ? record.round : 0…)`。
     * 本 store 的 round_no 是 `INT NOT NULL`，故就是 idx_agent_rounds_request 上的 MAX。
     *
     * @returns {Promise<number|null>} 该会话的最大 round；**空存储返回 null**
     *   （引擎据此派生 round 0，与全量路径 Math.max(0) 的空 store 行为一致）。
     */
    async loadMaxRound(runId) {
      if (typeof runId !== "string" || runId === "") return null;
      // `legacy` 档从旧表取 MAX，`new` 档从 canonical 取 MAX；归一函数
      // （normalizeMaxRound）与空存储返回 null 的语义共用，避免实现分叉。
      const table = readMode() === TRANSCRIPT_READ_MODE_NEW ? CANONICAL_TABLE : "agent_rounds";
      const [rows] = await sequelize.query(`
        SELECT MAX(round_no) AS max_round
        FROM \`${table}\`
        WHERE request_id = :runId
      `, { replacements: { runId } });
      const maxRound = normalizeMaxRound(rows[0]?.max_round);
      // MAX() 零行时返回 NULL；有效值由 normalizeMaxRound 夹到契约要求的非负范围。
      if (!Number.isSafeInteger(maxRound)) return null;
      return maxRound;
    },
  };
}

// load() 与 loadByDedupKey() 共用同一份 agent_rounds 列集合：两条路径必须读到完全
// 相同的列，否则装配结果不可能逐字段一致（issue #1150 差异对等）。
// #1227 阶段 3 切片 C2：多取一列生成列 `kind`（`record_json.kind` 派生，0.23 消息行为
// `'message'`、载体行为 NULL）——legacy 档的**形状分流判据**就钉在它上面，不需要解析 JSON。
const ROUND_COLUMNS_SQL = `
  SELECT id, request_id, round_no, dedup_key, stop_reason, \`usage\`,
         folded, folded_range, record_json, ts, kind
  FROM agent_rounds
`;

/**
 * loadByDedupKey 候选集上界的默认值（issue #1166）。
 *
 * 取 200：远高于 max_tool_rounds 的约定上限 50（写入侧现已硬校验），同时给下面这些
 * “同会话多行”留充余量：种子轮、引擎每轮一行、appendUserTurn 预写的同轮行、
 * 折叠轮。它限的是“探针一次能取回多少候选”，不是会话轮数上限；真命中落在窗口外
 * 时探针当作未命中（语义见 loadByDedupKey 注释）。200 行候选 = 子行 IN(...) 的最坏
 * 入参也是 200，仍然是常量级开销。
 */
export const DEFAULT_DEDUP_CANDIDATE_LIMIT = 200;

/** 候选上界的环境变量覆盖名（运维取值非正整数时静默退回默认值，不抛错）。 */
export const DEDUP_CANDIDATE_LIMIT_ENV = "LLM_KIT_DEDUP_CANDIDATE_LIMIT";

/**
 * 每次调用重新解析，便于测试不重启进程就能改窗口；也避免模块加载时机不同导致
 * 环境变量没生效。
 *
 * @returns {number} 正整数候选上限
 */
export function resolveDedupCandidateLimit() {
  const raw = process.env[DEDUP_CANDIDATE_LIMIT_ENV];
  if (raw === undefined || raw === "") return DEFAULT_DEDUP_CANDIDATE_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_DEDUP_CANDIDATE_LIMIT;
}

/**
 * loadMaxRound 返回值归一（issue #1150）：只接受安全整数，否则一律当作
 * 「无可用的最大轮」返回 null；非空的安全整数夹到 0 或以上。
 *
 * 本表 round_no 是 `INT NOT NULL`，正常路径下 mysql2 直接回 JS number；仍保留
 * 数字字符串兼容（DECIMAL/BIGINT 类列 mysql2 会回字符串，此时直返会触引擎
 * TypeError），以及非安全整数（脏值 / NaN / Infinity / 1.5）→ null，与全量路径
 * 忽略非法 round、对合法 round 结果执行 Math.max(0, …) 一致。
 */
function normalizeMaxRound(value) {
  if (value === null || value === undefined) return null;
  const numeric = typeof value === "string" && /^\s*-?\d+\s*$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(numeric) ? Math.max(0, numeric) : null;
}

function makeHostSynthesizedMarker(record, fields, hasOriginalHostKey) {
  return {
    version: 1,
    fields,
    originalHostKey: {
      present: hasOriginalHostKey,
      ...(hasOriginalHostKey ? { value: record[HOST_SYNTHESIZED_FIELDS_KEY] } : {}),
    },
    originalFields: Object.fromEntries(fields.map((field) => {
      const present = Object.hasOwn(record, field);
      return [field, { present, ...(present ? { value: record[field] } : {}) }];
    })),
  };
}

function isHostSynthesizedMarker(value) {
  return isRecord(value)
    && value.version === 1
    && Array.isArray(value.fields)
    && value.fields.every((field) => ["dedupKey", "ts", "folded"].includes(field))
    && isRecord(value.originalHostKey)
    && typeof value.originalHostKey.present === "boolean"
    && isRecord(value.originalFields);
}

function isLegacyHostSynthesizedFields(value) {
  return Array.isArray(value)
    && value.length > 0
    && value.every((field) => ["dedupKey", "ts", "folded"].includes(field));
}

/**
 * **`agent_rounds.record_json` 的唯一推导入口**（issue #1227 阶段 3 切片 C1 抽出）。
 *
 * 写入侧（{@link createTouwakaTranscriptStore}.appendRound）与读侧对账/重建
 * （`lib/llm-kit-adapters/transcript-projection.js`）**必须**共用这一份推导：
 * 各写一份 `SUMMARY_FIELDS` 剔除 + 宿主合成字段标记，必然漂移；漂移之后“投影可重建”
 * 就变成“两套投影各自自洽”。
 *
 * 口径逐字等于 C1 之前 appendRound 内联的那段代码（纯提取，零行为变化）：
 * 1. 剔除 {@link SUMMARY_FIELDS}（`round`/`dedupKey`/`ts`/`messages`/`folded`/`foldedRoundRange`）；
 *    **round 0 种子轮例外**：保留 `messages`（种子轮的初始上下文只存在于 record_json）。
 * 2. 写入方没给的 `dedupKey`/`ts`/`folded` 记入宿主标记 `__hostSynthesizedColumns`
 *    （#1150 字段发明防止）；写入方自带同名键时封存原值。
 *
 * @param {object} record 写入方传入的整份 RoundRecord
 * @returns {{recordSnapshot: object, hostSynthesizedFields: string[], isSeedRound: boolean}}
 *   `recordSnapshot` 是要 JSON 序列化进 `agent_rounds.record_json` 的对象。
 */
export function buildAgentRoundRecordSnapshot(record) {
  const hostSynthesizedFields = [
    ...(record.dedupKey === undefined || record.dedupKey === null ? ["dedupKey"] : []),
    ...(record.ts === undefined || record.ts === null ? ["ts"] : []),
    ...(record.folded === undefined ? ["folded"] : []),
  ];
  const isSeedRound = record.round === 0;
  const summaryFields = isSeedRound
    ? SUMMARY_FIELDS.filter((field) => field !== "messages")
    : SUMMARY_FIELDS;
  const recordSnapshot = Object.fromEntries(
    Object.entries(record).filter(([key]) => !summaryFields.includes(key)),
  );
  const hasOriginalHostKey = Object.hasOwn(recordSnapshot, HOST_SYNTHESIZED_FIELDS_KEY);
  if (hostSynthesizedFields.length > 0 || hasOriginalHostKey) {
    recordSnapshot[HOST_SYNTHESIZED_FIELDS_KEY] = makeHostSynthesizedMarker(
      record,
      hostSynthesizedFields,
      hasOriginalHostKey,
    );
  }
  return { recordSnapshot, hostSynthesizedFields, isSeedRound };
}

/**
 * `SUMMARY_FIELDS` 的只读导出（#1227 阶段 3 C1）：对账器只用来**解释**差在哪，
 * 实际推导一律走 {@link buildAgentRoundRecordSnapshot}。冻结后不可被调用方改写，
 * 否则写入侧行为会跟着变。
 */
export const TRANSCRIPT_SUMMARY_FIELDS = Object.freeze([...SUMMARY_FIELDS]);

/**
 * 孤儿 chat_tool_calls 行的结构化告警（issue #1156 Stage B）。
 *
 * 中途失败 / crash 型孤儿由 appendRound 的单事务消除；同 dedup_key 并发竞态型孤儿由
 * agent_rounds INSERT IGNORE 后的 fail-fast 守卫消除。告警若出现，只可能是遗留数据或
 * 新缺陷——两者都值得进日志。
 *
 * 按孤儿 `round_id` 聚合后一个宿主只打一条，避免一次 load() 刷出上百行日志。
 * logger 由 createTouwakaTranscriptStore 注入（默认项目单例 lib/logger.js）。
 *
 * **处置是丢弃，不是回落挂载**（issue #1156 Stage C 的语义修正）：基点 26a5df7 的读
 * 语义就是丢弃（`WHERE round_id IN (:roundIds)` 取不到孤儿行），挂到首轮会把 tool 行
 * 污染成首轮内容、进而污染 resume 上下文。这里只保留"可观测"这一项增量。
 */
function warnOrphanToolRows({ logger, runId, orphanRows }) {
  const grouped = new Map();
  for (const row of orphanRows) {
    const key = String(row.round_id ?? "");
    const entry = grouped.get(key)
      ?? { orphan_round_id: row.round_id ?? null, tool_row_count: 0, sample_tool_use_ids: [] };
    entry.tool_row_count += 1;
    if (entry.sample_tool_use_ids.length < 5) entry.sample_tool_use_ids.push(row.tool_use_id);
    grouped.set(key, entry);
  }
  for (const entry of grouped.values()) {
    try {
      logger?.warn?.(
        "[llm-kit-adapters] chat_tool_calls 孤儿行：round_id 找不到宿主轮次，已丢弃（与基点读语义一致）",
        {
          event: "transcript_orphan_tool_row",
          request_id: runId,
          orphan_round_id: entry.orphan_round_id,
          orphan_tool_row_count: entry.tool_row_count,
          sample_tool_use_ids: entry.sample_tool_use_ids,
          // 处置结论：这些行不装配进任何轮次（#1156 Stage C 语义修正，基点也是丢弃）
          disposition: "dropped",
        },
      );
    } catch {
      // 观测不得把读路径带倒：日志实现抛错（例：logs/ 不可写）不影响 load()
    }
  }
}

/**
 * `new` 读档的列集合（#1156 Stage C）：canonical 行本身即完整 RoundRecord，
 * 不需要子行，也不需要展示面那些补齐列。
 *
 * 与 legacy 的 `ROUND_COLUMNS_SQL` 同构：三个读方法共用一份，避免两条路径读到不同列。
 */
const CANONICAL_ROUND_COLUMNS_SQL = `
  SELECT id, request_id, round_no, dedup_key, record_json, created_at, updated_at
  FROM ${CANONICAL_TABLE}
`;

/**
 * canonical 行 → RoundRecord（`new` 档的唯一装配入口）。
 *
 * **不重新发明装配**：canonical record_json 按决策③′ 就是整份 RoundRecord 原样，
 * 所以这里只能做 JSON 反序列化，一个字段也不添、不删、不改名。任何“顺手补个默认值”
 * 都会把 #1150 的字段发明防止在 `new` 档重新引入。
 */
function canonicalRecordOf(row) {
  return parseJsonColumn(row?.record_json) ?? {};
}

/**
 * `new` 档的 load()：以 canonical 为真相按同一顺序取回全部轮。
 *
 * 排序与 legacy 逐字一致（`round_no ASC, id ASC`）：erix 契约的“同轮保序”靠二级键 id
 * （Utils.newID 时间戳前缀、单调），canonical 的主键同样是 atr_ + newID(20)，所以同一
 * 轮多行（appendUserTurn 预写的用户行 vs 引擎轮）的相对顺序与展示面一致。
 */
async function loadCanonicalRounds({ sequelize, runId }) {
  const [rounds] = await sequelize.query(CANONICAL_ROUND_COLUMNS_SQL + `
    WHERE request_id = :runId
    ORDER BY round_no ASC, id ASC
  `, { replacements: { runId } });
  return rounds.map(canonicalRecordOf);
}

/**
 * `new` 档的 loadByDedupKey()：候选窗口与判据与 legacy 逐条对齐（#1150 + #1166），
 * 只把“取行”从 agent_rounds 换成 canonical、“装配”从 assembleRoundRecord 换成 JSON 反序列化。
 *
 * 为什么判据仍然成立：legacy 装配后 `record.dedupKey` 是列值，但写入方没给 dedupKey 时
 * #1150 的宿主标记会把它**删掉**，于是 `recordKey()` 落到 roundKey；canonical 侧写
 * 入方没给就压根没这个键，同样落到 roundKey。两个键都没有时两侧都落到
 * `<runId>:round:<n>`（= 写侧当时算出的列值）。两侧对同一轮的判据结果不可能分叉。
 *
 * 窗口外真命中仍按“未命中”返回 null（不抛错、不放宽判据），与 legacy 一致。
 */
async function loadCanonicalByDedupKey({ sequelize, runId, dedupKey }) {
  const candidateLimit = resolveDedupCandidateLimit();
  const [recentCandidates] = await sequelize.query(CANONICAL_ROUND_COLUMNS_SQL + `
    WHERE request_id = :runId
      AND (dedup_key = :dedupKey
           OR JSON_UNQUOTE(JSON_EXTRACT(record_json, '$.roundKey')) = :dedupKey)
    ORDER BY round_no DESC, id DESC
    LIMIT :candidateLimit
  `, { replacements: { runId, dedupKey, candidateLimit } });
  // 倒序取回后翻正，与 load() 同序，否则“最近 N 条”里取哪一条会分叉。
  // 判据与写侧共用 recordKey()（#1227 B1）：canonical 的 record_json 是写入方原样，
  // 缺 dedupKey/roundKey 时与 legacy 一样回落到 <runId>:round:<n>（那正是写侧当时算出的
  // dedup_key 列值），两档结论因此不会分叉。
  for (const row of recentCandidates.slice().reverse()) {
    const record = canonicalRecordOf(row);
    if (recordKey(runId, record) === dedupKey) return record;
  }
  return null;
}

/**
 * legacy 读档的**形状分流装配**（issue #1227 阶段 3 切片 C2）。
 *
 * ── 为什么需要分流 ────────────────────────────────────────────────────────────
 * 0.23 起引擎把一轮拆成「载体行 + 消息行」（`kind:"message"`，一条消息一行）：
 * 载体行（`kind IS NULL`，key `<runId>:engine:round:<n>`）只留轮元数据，正文全在消息行里；
 * 而 `messages` / `chat_tool_calls` 子行的 `round_id` 钉在**消息行**上（写侧 appendRound
 * 就是拿当前行的 id 当 round_id）。于是“一行 agent_rounds = 一轮”在 0.23 下不再成立：
 * 逐行装配会让每轮多出 0–2 个**裸消息轮**（子行挂在别的行上，自身装配出 0 条消息）。
 * 实测 5 个真请求：16 vs 7、7 vs 4、8 vs 5 轮（多出 9/3/3 个空轮）。
 *
 * ── 为什么不能无脑全换成 carrier-only ───────────────────────────────────────
 * 存量老账本（0.23 之前写入）**没有** `kind='message'` 行，`agent_rounds` 的行**本身就是轮宿主**、
 * 正文就在它自己的子行上。无脑 carrier-only（只留载体行、只挂消息行子行）在它们身上会把
 * 正文全读没（实测 30 个老请求：正文/工具行归零，差异 3–62 条）。
 *
 * ── 分流判据（**每请求一次**，禁止逐行判）────────────────────────────────────
 * `rounds.some(row => row.kind === "message")` —— 一次判定整个请求走哪一档，判定后不再
 * 逐行切换：同一请求里两种行混着读会拼出“半新半旧”的轮（一半正文挂在载体上、一半挂在
 * 消息行上），那种形状谁也没写过、也没人验证过。
 *   - 无消息行（老账本）⇒ **逐行装配**，与 C2 之前**逐字一致**（`rounds.map(assembleRoundRecord)`
 *     + 末尾 fold，老账本没有可折叠行 ⇒ fold 原样返回入参，零改写）。
 *   - 有消息行（0.23）⇒ **载体行当轮宿主**：装配后**没有任何正文的裸消息行不单独成轮**
 *     （`messages.length === 0` 且该轮有载体行），剩下的照旧交给上游 `foldMessageRows`
 *     把消息行的正文折回载体行——载体由**上游自己选**（`isRoundCarrier` 是上游内部判据、
 *     刻意不外露，宿主不该复制一份），`partOf` 分片合并、`ts` 信封、幂等守卫全部走上游口径。
 *     只丢“装不出正文”的行：0.23 里一条消息行的正文要么落成 `messages` 行、要么落成
 *     `chat_tool_calls` 行（`round_id` 钉在它身上），两者都没有就是真的没有正文可丢
 *     （纯 `tool_result` 分片行的结果正文归 `tool_use` 那一行，不在它身上）。
 *     崩溃在轮行落盘之前（该轮**没有载体行**）时一行不删——上游折叠契约要求此时消息行
 *     “原样留在数组里，一个字节都不改”，`roundsWithCarrier` 就是这条守卫。
 *
 * ── `mode: "carrier-only"`（只给探针用）──────────────────────────────────
 * 无条件只取载体行、把该轮消息行的子行挂到载体上再折一次——这是 C1 探针的“候选修法”
 * 口径，用来量“无脑 carrier-only 在老账本上会丢多少内容”（分流设计的反证材料）。
 * 运行时**从不**走这一档。多载体轮（`:resume` 预落盘行 + 引擎轮行）下它需要一个载体选择，
 * 这里按上游 `isRoundCarrier` 同式取第一条（`:round:<n>` / `:round:<n>:resume` 结尾）——
 * 该判据只服务探针，运行时路径不依赖它。
 *
 * @param {{
 *   rounds: Array<object>,        // agent_rounds 原样行（含生成列 kind），已按 round_no ASC, id ASC
 *   messageRows: Array<object>,   // 该请求全部 messages 行（snake_case，已按 round_id, sequence_no）
 *   toolRows: Array<object>,      // 已剔除孤儿的 chat_tool_calls 行（snake_case）
 *   mode?: "dispatch"|"carrier-only",
 * }} params
 * @returns {Array<object>} 折叠后的记录（与 `load()` 返回形状一致）
 */
export function buildLegacyRoundRecords({
  rounds,
  messageRows,
  toolRows,
  mode = LEGACY_ASSEMBLY_DISPATCH,
}) {
  const messagesOf = (row) => messageRows.filter((child) => child.round_id === row.id);
  const toolsOf = (row) => toolRows.filter((child) => child.round_id === row.id);

  if (mode === LEGACY_ASSEMBLY_CARRIER_ONLY) {
    const grouped = groupRowsByRound(rounds);
    const assembled = [];
    for (const [roundNo, groupRows] of grouped) {
      const carrierRows = groupRows.filter((row) => row.kind !== "message");
      const messageRowIds = groupRows
        .filter((row) => row.kind === "message")
        .map((row) => row.id);
      if (carrierRows.length === 0) {
        // 无载体：消息行原样当宿主（与上游折叠契约一致，不丢任何行）
        for (const row of groupRows) assembled.push(assembleRoundRecord(row, messagesOf(row), toolsOf(row)));
        continue;
      }
      const attachRow = pickFoldCarrierRow(carrierRows, roundNo);
      // **C1 原口径**：只挂消息行的子行（载体自己的子行一概不挂）——老账本没有消息行，
      // 于是这一档会把它们读成空壳，这正是“无脑 carrier-only 不行”的反证材料。
      const attachedMessages = [];
      const attachedTools = [];
      for (const id of messageRowIds) {
        attachedMessages.push(...messageRows.filter((child) => child.round_id === id));
        attachedTools.push(...toolRows.filter((child) => child.round_id === id));
      }
      for (const row of carrierRows) {
        assembled.push(assembleRoundRecord(
          row,
          row === attachRow ? attachedMessages : [],
          row === attachRow ? attachedTools : [],
        ));
      }
    }
    return foldMessageRows(assembled);
  }

  // 逐行装配（老账本的唯一读法；也是 0.23 档的原料——每行的子行按自己的 id 挂）。
  const perRow = rounds.map((row) => assembleRoundRecord(row, messagesOf(row), toolsOf(row)));

  // **每请求一次**的形状判定（不逐行判）：老账本走逐行装配，语义与 C2 之前逐字一致。
  const hasMessageRows = rounds.some((row) => row.kind === "message");
  if (!hasMessageRows) return foldMessageRows(perRow);

  const roundsWithCarrier = new Set(
    rounds.filter((row) => row.kind !== "message").map((row) => row.round_no),
  );
  const kept = perRow.filter((record) => !(
    record.kind === "message"
    && (record.messages ?? []).length === 0
    && roundsWithCarrier.has(record.round)
  ));
  return foldMessageRows(kept);
}

/** legacy 装配档位：`dispatch` = 运行时（按形状分流）；`carrier-only` = 只给探针的反证口径。 */
export const LEGACY_ASSEMBLY_DISPATCH = "dispatch";
export const LEGACY_ASSEMBLY_CARRIER_ONLY = "carrier-only";

/** 按 round_no 分组，保持入参数组内的相对顺序（`Map` 的插入序 = 首次出现序）。 */
function groupRowsByRound(rounds) {
  const grouped = new Map();
  for (const row of rounds) {
    const list = grouped.get(row.round_no);
    if (list === undefined) grouped.set(row.round_no, [row]);
    else list.push(row);
  }
  return grouped;
}

/**
 * 探针档（`carrier-only`）的载体选择：与上游 `message-rows.js#isRoundCarrier` 同式——
 * key 以 `:round:<n>` 或 `:round:<n>:resume` 结尾的第一条；一条都不匹配则退回第一条。
 * 上游刻意不导出该判据（“载体形态属于实现口径，宿主不该依赖它”），故**运行时路径不用它**
 * （运行时靠 `foldMessageRows` 自己选载体）。
 */
function pickFoldCarrierRow(carrierRows, roundNo) {
  const suffix = `:round:${String(roundNo)}`;
  return carrierRows.find((row) => {
    const key = String(row.dedup_key ?? "");
    return key.endsWith(suffix) || key.endsWith(`${suffix}:resume`);
  }) ?? carrierRows[0];
}

/**
 * legacy 读档的**取行**（#1227 阶段 3 切片 C2 抽出）：`agent_rounds` 全部行（带生成列
 * `kind`）+ 本请求的 `messages` 行 + **非孤儿**的 `chat_tool_calls` 行。
 *
 * 三个调用方共用这一份：
 *   - `store.load()` 的 legacy 档（形状分流装配）
 *   - `loadByDedupKey()` 的 legacy 档（候选轮装配，判据与 load() 同源）
 *   - `transcript-projection.js` 的 `loadCarrierOnlyRounds()` 探针（`mode: "carrier-only"`）
 *
 * 各写一份取行必然漂移（列集合 / 排序 / 孤儿口径都是语义的一部分）。
 *
 * 排序与孤儿处置与 Stage B/C 逐字一致：
 *   - 同轮保序（issue #1146）：`round_no ASC, id ASC`（id 是 `Utils.newID` 时间戳前缀、单调）；
 *   - 孤儿 tool 行（round_id 找不到宿主轮）**丢弃**（与基点 26a5df7 读语义一致），但单独返回给
 *     调用方以便打结构化告警（不再静默）。
 *
 * @param {{sequelize: import("sequelize").Sequelize, runId: string}} params
 * @returns {Promise<{rounds: object[], messageRows: object[], toolRows: object[], orphanToolRows: object[]}>}
 */
export async function loadLegacyRawRows({ sequelize, runId }) {
  const [rounds] = await sequelize.query(ROUND_COLUMNS_SQL + `
    WHERE request_id = :runId
    ORDER BY round_no ASC, id ASC
  `, { replacements: { runId } });
  if (rounds.length === 0) {
    return { rounds: [], messageRows: [], toolRows: [], orphanToolRows: [] };
  }

  const roundIds = rounds.map((row) => row.id);
  const [messageRows, toolRows] = await Promise.all([
    sequelize.query(`
      SELECT id, role, content, reasoning_content, round_id, sequence_no, meta_json
      FROM messages
      WHERE round_id IN (:roundIds)
      ORDER BY round_id ASC, sequence_no ASC
    `, { replacements: { roundIds } }),
    // #1156 Stage B 可观测性：谓词从 `round_id IN (...)` 扩成它的**超集**
    // （OR request_id），目的是把孤儿 tool 行（round_id 找不到宿主轮）也取回来以便
    // 告警。下方装配仍按 `row.round_id === round.id` 逐轮筛，所以**返回语义一字
    // 未改**：孤儿行既不挂到任何轮也不报错，只是不再静默。
    sequelize.query(`
      SELECT tool_use_id, round_id, name, input_json, result_json, is_error, duration_ms, created_at
      FROM chat_tool_calls
      WHERE round_id IN (:roundIds) OR request_id = :runId
      ORDER BY round_id ASC, created_at ASC, tool_use_id ASC
    `, { replacements: { roundIds, runId } }),
  ]);

  // 孤儿 tool 行：round_id 不在本会话任何一行 agent_rounds 里。单事务消除中途失败 /
  // crash 型孤儿；同 dedup_key 并发竞态由 appendRound 的守卫在写子行前抛错并回滚。
  // 告警若出现，只可能是遗留数据或新缺陷。
  // **处置：丢弃**——与基点 26a5df7 的读语义逐字一致（基点 SQL 是
  // `WHERE round_id IN (:roundIds)`，孤儿行根本取不回来，等于静默丢弃）。Stage B 曾按
  // 工单里一条错误前提把它实现成「挂到首轮」，那恰恰引入了轮次归属污染（tool 行被
  // 当成第 0 轮内容喂进 resume 上下文），Stage C 已改回丢弃。差别只剩**不再静默**：
  // 调用方拿到 orphanToolRows 后打结构化告警（warnOrphanToolRows 内部 try/catch 包住，
  // 日志实现抛错不许带倒 load()）。
  const hostRoundIdSet = new Set(roundIds);
  const ownedToolRows = [];
  const orphanToolRows = [];
  for (const row of toolRows[0]) {
    (hostRoundIdSet.has(row.round_id) ? ownedToolRows : orphanToolRows).push(row);
  }
  return { rounds, messageRows: messageRows[0], toolRows: ownedToolRows, orphanToolRows };
}

/**
 * 单轮装配（load 与 loadByDedupKey 共用的唯一实现，issue #1150）。
 *
 * 输入：一行 agent_rounds + 该轮的 messages 行（已按 sequence_no 排序）
 *      + 该轮的 chat_tool_calls 行（已按 created_at, tool_use_id 排序）。
 * 输出：与拆行前 RoundRecord 逐字段等价的记录（保真面见文件头声明）。
 */
export function assembleRoundRecord(round, roundMessages, roundTools) {
  const record = parseJsonColumn(round.record_json) ?? {};
  // 只认新格式宿主标记（或旧版生成的字段名单）；其他同名值是写入方字段，必须原样保留。
  const rawHostMarker = record[HOST_SYNTHESIZED_FIELDS_KEY];
  const hostMarker = isHostSynthesizedMarker(rawHostMarker) ? rawHostMarker : null;
  const legacySynthesized = hostMarker === null && isLegacyHostSynthesizedFields(rawHostMarker)
    ? rawHostMarker
    : [];
  const synthesized = hostMarker?.fields ?? legacySynthesized;
  if (hostMarker !== null || legacySynthesized.length > 0) {
    delete record[HOST_SYNTHESIZED_FIELDS_KEY];
  }
  record.round = round.round_no;
  record.ts = round.ts;
  record.dedupKey = round.dedup_key;
  // `agent_rounds.folded` 是 `BIT(1) NOT NULL DEFAULT b'0'`：mysql2 在没有连接级 typeCast 的
  // 连接上返回 `Buffer`，`Boolean(Buffer.from([0])) === true` ⇒ 每个旧行都会被读成「已折叠」
  // （#1227 C2c 与 `is_error` 同一类缺陷，同一转换器）。列 NOT NULL ⇒ `null`/`0` 不可区分
  // 对本列**不敏感**（见 bit-column.js 文件头）。
  record.folded = bitToBoolean(round.folded);
  const foldedRange = parseJsonColumn(round.folded_range);
  if (foldedRange !== undefined) record.foldedRoundRange = foldedRange;
  const usage = parseJsonColumn(round.usage);
  // response 保真（issue #1146）：response 已移出 SUMMARY_FIELDS，新写的行在
  // record_json 里已有**完整** response（含 content）；列合成只有
  // stopReason/usage 两项，无条件覆盖会把完整的 response.content 擦掉。
  // 故改成 record_json 优先，仅当其中缺 response（本次升级前写入的历史行，
  // 其 record_json 由旧白名单剔掉了 response）时才用列合成兼容。
  if (record.response === undefined || record.response === null) {
    const response = {};
    if (round.stop_reason !== null && round.stop_reason !== undefined) {
      response.stopReason = round.stop_reason;
    }
    if (usage !== undefined) response.usage = usage;
    if (Object.keys(response).length > 0) record.response = response;
  }

  // 无拆行行的轮（round 0 种子：appendRound 有意不拆行，messages 只存在于
  // record_json）：原样取回 record_json.messages，不做 tool_use/tool_result
  // 合成（种子里的历史块早已是完整 canonical 形态）。其余轮 record_json 不含
  // messages，照常按拆行重组。
  const recordJsonMessages = Array.isArray(record.messages) ? record.messages : null;
  const hasSplitRows = roundMessages.length > 0 || roundTools.length > 0;
  record.messages = recordJsonMessages !== null && !hasSplitRows
    ? recordJsonMessages
    : reconstructMessages(roundMessages, roundTools);
  for (const field of ["dedupKey", "ts", "folded"]) {
    if (synthesized.includes(field)) {
      delete record[field];
      const original = hostMarker?.originalFields[field];
      if (original?.present) {
        record[field] = Object.hasOwn(original, "value") ? original.value : undefined;
      }
    }
  }
  if (hostMarker?.originalHostKey.present) {
    record[HOST_SYNTHESIZED_FIELDS_KEY] = Object.hasOwn(hostMarker.originalHostKey, "value")
      ? hostMarker.originalHostKey.value
      : undefined;
  }
  return record;
}

/**
 * 重组一轮的 canonical messages（load 保真的核心）。
 *
 * - messages 行按 sequence_no 还原 text/reasoning/multimodal 块；
 * - 本轮 chat_tool_calls 还原 tool_use 块：assistant 行存在则追加其 content 尾，
 *   否则合成纯 tool_use assistant 消息（erix 轮首形态 / 轮中用户文本后形态，
 *   按 sequence 空隙插入正确位置）；
 * - 有 result_json 的行还原独立 user tool_result 消息，紧随其后。
 *
 * 块顺序约定：canonical 消息块序为 [text..., tool_use..., reasoning]（文本 → 工具
 * 调用 → 思考）。拆行后 tool_use 归 chat_tool_calls、reasoning 归 reasoning_content
 * 列，块间相对位置不再可记录，load 只能按此约定还原（content 列 → text/multimodal
 * 块，chat_tool_calls → 追加 assistant 行尾 tool_use，reasoning_content 列 → 还原
 * reasoning 块）；非该约定的块序无法保真。touwaka 无 run snapshot capability，erix
 * 仅在 resume 时调用 load，实际不会触发顺序敏感路径。
 */
function reconstructMessages(roundMessages, roundTools) {
  const base = [];
  for (const row of roundMessages) {
    const message = canonicalFromRow(row);
    if (message) base.push({ sequenceNo: row.sequence_no, message });
  }
  if (roundTools.length === 0) {
    return base.map((entry) => entry.message);
  }

  const toolUseBlocks = roundTools.map((row) => ({
    type: "tool_use",
    id: row.tool_use_id,
    name: row.name,
    ...(row.input_json ? { input: JSON.parse(row.input_json) } : {}),
  }));
  // erix 契约：一轮的全部 tool_result 合并为一个独立 user 消息（content 数组）
  const toolResultBlocks = roundTools
    .filter((row) => row.result_json !== null && row.result_json !== undefined)
    .map((row) => {
      const duration = durationMsOrNull(row.duration_ms);
      return {
        type: "tool_result",
        tool_use_id: row.tool_use_id,
        content: JSON.parse(row.result_json),
        // #1227 阶段 3 切片 C2c：只有列真为 1 才挂 `is_error`，为 0 时**不写该键**
        // （引擎契约：无键 = 非错误）。旧写法 `row.is_error ? ...` 在 Buffer 上恒真，
        // 会给**每一个** tool_result 挂假 `is_error:true`，污染 resume 上下文与 legacy 展示，
        // 并把假阳性回填进 canonical（2026-10-09 那批 29 条即由此产生）。
        ...(bitToBoolean(row.is_error) ? { is_error: true } : {}),
        ...(duration === null ? {} : { duration }),
      };
    });
  const toolResultMessages = toolResultBlocks.length > 0
    ? [{ role: "user", content: toolResultBlocks }]
    : [];

  const assistantIndex = base.reduce(
    (found, entry, index) => (entry.message.role === "assistant" ? index : found),
    -1,
  );

  if (assistantIndex >= 0) {
    // assistant 行在：tool_use 块追加其 content 尾，tool_result 消息紧随其后
    base[assistantIndex].message.content.push(...toolUseBlocks);
    base.splice(assistantIndex + 1, 0, ...toolResultMessages.map((message) => ({
      sequenceNo: null,
      message,
    })));
    return base.map((entry) => entry.message);
  }

  // 纯 tool_use assistant（无文本行）：合成 assistant 消息 + tool_result 消息。
  // 定位：最后一行 user 的 sequence_no 与行位有空隙（说明其后原本还有被跳过的
  // tool_result/hint 消息）则插到该行之前；否则追加轮尾（用户文本行之后 / 空轮）。
  const synthesized = [
    { sequenceNo: null, message: { role: "assistant", content: toolUseBlocks } },
    ...toolResultMessages.map((message) => ({ sequenceNo: null, message })),
  ];
  let insertAt = base.length;
  if (base.length > 0) {
    const last = base[base.length - 1];
    const hasGapBeforeLast = last.sequenceNo !== null
      && last.sequenceNo > base.length - 1;
    if (last.message.role === "user" && hasGapBeforeLast) {
      insertAt = base.length > 1 ? base.length - 1 : 0;
    }
  }
  base.splice(insertAt, 0, ...synthesized);
  return base.map((entry) => entry.message);
}
