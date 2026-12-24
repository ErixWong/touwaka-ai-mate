// 有序 id 生成器 + **本仓的类型前缀登记表**（工单 #1326 切片 1 新建；本仓唯一一份前缀账）。
//
// 【为什么运行时里要有这一份】
//   本仓此前主键生成散在 `lib/utils.js` 的 `Utils.newID()`（无类型前缀、无工位），
//   「新 id 一律带类型前缀」只是 `docs/design/data-model.md` 里的一张口头表。
//   #1326 把它变成结构性的：生成器在这里、登记表在这里，**没登记就 `prefixOf()` 抛**，
//   于是「带前缀」不是靠记得，而是靠拿不到前缀就写不出一行。
//   算法形状搬参考仓 `packages/database/src/ids.js`（工单 `feat-261111-04`），坐标按本仓改。
//
// 【形态】`newId("attachment")` ⇒ `att_` + 定长 20 字符（时间戳 9 + 工位 1 + 同刻计数 10）。
//   时间戳段是**进制转换**出来的 31 进制毫秒数（不是字符替换式混淆 —— 后者不保序），
//   于是字典序 = 生成序。字符集去掉 `0/o/1/i/l`：id 会被 LLM 与人读抄，形近字符是真实故障源。
//
// 【三条保证与它们的边界（边界必须写出来，否则「有序」会被当魔法）】
//   1. **同进程同毫秒严格递增**：低位计数器 + 按「计数器段宽度 + 工位」**分桶**的单调状态
//      （不分桶 = 交替生成不同宽度的 id 时两个宽度互相踩状态）。
//   2. **时钟回拨不倒退**：`now < state.ms` 时**沿用** `state.ms` 抬 1ms 继续递增，
//      绝不把状态时间戳拉回 `Date.now()`（拉回去 = 生成的 id 比上一条小）。
//   3. **同毫秒跨进程不重复**：工位数字编在时间戳之后的第一位。本仓工位来自 `TOUWAKA_ID_SLOT`
//      （缺省 0）。⚠ **边界**：参考仓用 `pg_try_advisory_lock` 结构性独占工位，**本仓没有搬那一段**
//      （没有 advisory lock 独占工位）⇒ 多实例部署必须**逐实例显式给不同的 `TOUWAKA_ID_SLOT`**。
//      撞了的后果不是静默错序，而是主键冲突 ⇒ 唯一性的权威始终是数据库约束，不是这里。
//   ⚠ **id 不承担排序**：主键「有序」只用于**写入局部性**与**排查时的人眼可读**，
//      不承担业务排序；排序键另说（时间列 / 显式 seq），拿主键排序就是让它兼任身份与排序键。
//
// 【写入闸门 vs 守卫】`looksLikeOrderedId()` / `looksLikeLegacyId()` 只用于守卫与对账，
//   **不是写入闸门**。本仓**刻意不加 DDL CHECK**（#1326 裁决 5：存量库里是 20 裸 ID 与 36 位客户端
//   UUID 并存，一条 CHECK 会当场拒收存量行），所以形状纪律落在两处：`prefixOf()` 对未登记 kind 抛错，
//   以及 `tests/id-contract.test.mjs` 的形状/登记表自检。
import { randomBytes } from 'node:crypto';

/** 无混淆字符集（31 进制数字表）：去掉 `0/o`、`1/i/l`。 */
export const SAFE_CHARS = '23456789abcdefghjkmnpqrstuvwxyz';
/** 进制 = 字符集长度 = 31，同时也是可用工位数（0..30）。 */
export const ID_BASE = SAFE_CHARS.length;
/** 时间戳段宽度（定长 ⇒ 字典序按时间对齐）。 */
export const TIMESTAMP_WIDTH = 9;
/** 工位段宽度（恒 1：31 个字符正好覆盖 0..30）。 */
export const SLOT_WIDTH = 1;
/** id 主体长度 = 9 + 1 + 10 = 20。 */
export const ID_BODY_LENGTH = 20;
/** 同毫秒计数器段宽度 = 主体 - 时间戳 - 工位 = 10。 */
export const ID_COUNTER_WIDTH = ID_BODY_LENGTH - TIMESTAMP_WIDTH - SLOT_WIDTH;
/** 时间戳段可表示的最大毫秒数；超出即定长失效 ⇒ 响亮失败，不静默截断。 */
export const MAX_TIMESTAMP_MS = ID_BASE ** TIMESTAMP_WIDTH;
/** 主键列宽（`varchar(32)`）；`前缀_主体` 必须装得下，装不下当场抛。 */
export const ID_MAX_LENGTH = 32;
/** 显式工位的环境变量名（多实例部署必须逐实例给不同值；本仓无 advisory lock 独占工位）。 */
export const ID_SLOT_ENV = 'TOUWAKA_ID_SLOT';

/**
 * **类型前缀登记表**（本仓唯一一份；`docs/design/data-model.md` §ID 前缀登记 指这里）。
 * 规则：一张新表一个新键；**没登记就不许生成**（`prefixOf()` 抛）。前缀逐字取自工单 #1326 契约表，
 * 不许在这里改前缀、不许漏条、不许加条（判据在 `tests/id-contract.test.mjs` 的自检格里钉着）。
 */
export const ID_PREFIXES = Object.freeze({
  // 平台核心
  user: 'usr',
  user_profile: 'upr',
  expert: 'exp',
  solution: 'sol',
  task: 'tsk',
  topic: 'top',
  chat_message: 'msg',
  chat_request: 'req',
  agent_run: 'arun',
  std_cleaning_run: 'stcl',
  provider: 'prv',
  ai_model: 'mdl',
  skill: 'skl',
  skill_tool: 'skt',
  skill_parameter: 'skp',
  user_skill_parameter: 'usp',
  role: 'rol',
  permission: 'perm',
  department: 'dep',
  position: 'pos',
  knowledge_base: 'kb',
  kb_article: 'kba',
  kb_section: 'kbs',
  kb_paragraph: 'kbp',
  kb_tag: 'kbt',
  attachment: 'att',
  agent_round: 'round',
  agent_transcript_round: 'atr',
  cfa_rule_set: 'crs',
  cfa_rule_stage: 'crg',
  contract_record: 'cmr',
  contract_content: 'cct',
  els_library: 'elb',
  els_word: 'ewd',
  els_study_day: 'esd',
  els_material: 'ema',
  mcp_server: 'mcs',
  mcp_credential: 'mcc',
  mcp_tools_cache: 'mtc',
  // 文档平台
  document: 'doc',
  doc_source_ref: 'sr',
  document_revision: 'dr',
  document_collection: 'dc',
  doc_outline: 'dol',
  document_chunk: 'chk',
  doc_process_run: 'dpr',
  doc_ocr_result: 'ocr',
  doc_ocr_image: 'oci',
  doc_compare_run: 'dcr',
  doc_tag: 'dt',
  doc_binding: 'dbi',
  // App 平台
  mini_app: 'mapp',
  mini_app_row: 'mar',
  mini_app_file: 'maf',
  app_record: 'arec',
  app_state: 'ast',
  app_row_handler: 'arh',
  app_clock_registry: 'acr',
  app_tick_run: 'tkr',
  app_tick_log: 'tkl',
  app_enterprise: 'ent',
  // Notes（本仓只有 note_record 这张表；note_version/note_share_link/note_transaction 三表不存在，不登记）
  note_record: 'nr',
  // Standard / Contract / ELS
  standard: 'std',
  standard_ref_anchor: 'sra',
  anchored_section: 'ans',
  contract_org_node: 'cno',
  contract_row: 'crow',
  contract_version: 'cvv',
  els_notebook: 'enb',
  els_review: 'erv',
  els_preference: 'esp',
  mcp_user_credential: 'muc',
});

/** 主体形状的字符串形式（给 DDL CHECK 与守卫用）。 */
export const ID_BODY_PATTERN_SOURCE = `[${SAFE_CHARS}]{${ID_BODY_LENGTH}}`;

/** 取某个逻辑类别的前缀（未登记 ⇒ 抛，不猜、不退回「无前缀」）。*/
export function prefixOf(kind) {
  const prefix = ID_PREFIXES[kind];
  if (prefix === undefined) {
    throw new TypeError(
      `id 前缀未登记：${JSON.stringify(kind)} —— 新表要在 lib/id.js 的 ID_PREFIXES 加一行（本仓纪律：新 id 必带类型前缀）`,
    );
  }
  return prefix;
}

/** 均匀取 `count` 个 base-31 数字（**拒绝采样**去掉取模偏置：256 % 31 ≠ 0，裸 `byte % 31` 会让低位概率偏高）。*/
function randomDigits(count) {
  const digits = [];
  while (digits.length < count) {
    for (const byte of randomBytes(count - digits.length + 8)) {
      if (byte >= ID_BASE * Math.floor(256 / ID_BASE)) continue;
      digits.push(byte % ID_BASE);
      if (digits.length === count) break;
    }
  }
  return digits;
}

/** **进制转换**（不是字符替换）：低位补齐到 TIMESTAMP_WIDTH 位，保证定长且保序。*/
function timestampPart(ms) {
  if (!Number.isSafeInteger(ms) || ms < 0) {
    throw new TypeError(`id 时间戳必须是非负整数毫秒，实得 ${String(ms)}`);
  }
  if (ms >= MAX_TIMESTAMP_MS) {
    throw new RangeError(`id 时间戳 ${ms}ms 超出 ${TIMESTAMP_WIDTH} 位 ${ID_BASE} 进制的容量 —— 定长失效，必须换宽度而不是截断`);
  }
  let out = '';
  let value = ms;
  for (let i = 0; i < TIMESTAMP_WIDTH; i += 1) {
    out = SAFE_CHARS[value % ID_BASE] + out;
    value = Math.floor(value / ID_BASE);
  }
  return out;
}

/** 最低位进位；用尽（全 30 → 全 0）返回 false，由调用方抬状态时间戳。*/
function increment(digits) {
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    if (digits[i] < ID_BASE - 1) { digits[i] += 1; return true; }
    digits[i] = 0;
  }
  return false;
}

/** 单调状态按「计数器段宽度 + 工位」分桶（见文件头保证 1）。*/
const monotonicStates = new Map();

/** 解析显式工位（缺省 0；非法 ⇒ `TypeError`）。*/
function resolveSlot() {
  const raw = process.env[ID_SLOT_ENV];
  if (raw === undefined || String(raw).trim() === '') return 0;
  const slot = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isSafeInteger(slot) || slot < 0 || slot > ID_BASE - 1 || String(slot) !== String(raw).trim()) {
    throw new TypeError(`${ID_SLOT_ENV} 必须是 0..${ID_BASE - 1} 的整数，实得 ${JSON.stringify(raw)}`);
  }
  return slot;
}

/**
 * 生成某个逻辑类别的主键：`<前缀>_<20 字符主体>`。
 * 长度上限由列宽给（`ID_MAX_LENGTH`）：装不下就抛，别让数据库在写入时静默截断成 32 字符。
 */
export function newId(kind) {
  const prefix = prefixOf(kind);
  const slot = resolveSlot();
  const key = `${ID_COUNTER_WIDTH}|${slot}`;
  const nowMs = Date.now();
  let state = monotonicStates.get(key);
  if (!state) {
    state = { ms: nowMs, digits: randomDigits(ID_COUNTER_WIDTH) };
    monotonicStates.set(key, state);
  } else if (nowMs > state.ms) {
    state.ms = nowMs;
    state.digits = randomDigits(ID_COUNTER_WIDTH);
  } else if (!increment(state.digits)) {
    // 计数器用尽（31^10 ≈ 8.2e14 次/毫秒，实际到不了）或时钟回拨后仍要继续递增：抬状态时间戳。
    state.ms += 1;
    state.digits = randomDigits(ID_COUNTER_WIDTH);
  }
  const id = `${prefix}_${timestampPart(state.ms)}${SAFE_CHARS[slot]}${state.digits.map((d) => SAFE_CHARS[d]).join('')}`;
  if (id.length > ID_MAX_LENGTH) {
    throw new TypeError(`id ${id} 长 ${id.length} 超过列宽 ${ID_MAX_LENGTH} —— 换短前缀或加宽列，别交给数据库截断`);
  }
  return id;
}

/** 是不是**新**生成器的形态（守卫与迁移核对用，不当写入闸门）。*/
export function looksLikeOrderedId(value) {
  return typeof value === 'string' && new RegExp(`^[A-Za-z][A-Za-z0-9_]*_${ID_BODY_PATTERN_SOURCE}$`).test(value);
}

/** 是不是**旧** `Utils.newID(20)` 的形态：恰好 20 字符、纯安全集、无下划线（守卫与对账用，不是闸门）。*/
export function looksLikeLegacyId(value) {
  return typeof value === 'string' && new RegExp(`^${ID_BODY_PATTERN_SOURCE}$`).test(value);
}

/** 单测用：丢掉单调状态（不影响已写出的 id）。*/
export function resetIdStateForTests() {
  monotonicStates.clear();
}
