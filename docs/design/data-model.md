# Touwaka 数据模型

本文档登记 touwaka 主库（`touwaka_mate`，MariaDB/InnoDB，utf8mb4）中
由应用代码直接维护的横切数据表与 ID 前缀约定。各平台专属表（文档平台等）
见 `docs/design/doc-platform/data-model.md` 等专题文档；全量表结构以
`scripts/upgrade-database.js` 增量迁移与 `models/` 生成物为准。

## 表登记

### 1. `note_record`

对应模型：`models/note_record.js`（sequelize-auto 生成物，禁止手改）

引入：issue #1132 决策 3 修订（Phase 3 阶段三）。erix NoteRecord 的
持久化存储，替代阶段二的 Redis 方案（Lua CAS + PXAT）。
**#1132 决策 3 里的「存储层乐观锁（record_version CAS）并发校验已于 issue #1203
废除，只留 `uk_scope_ref_key` 唯一键这一层**：notes 是小抄，语义就是 key/value +
更新时间，不该有版本号；读-改-写由调用方（LLM）自己负责，真撞了就后写覆盖。

作用：

- 存储 erix `NoteRecord` 完整 JSON（`record` 列，LONGTEXT）
- `scope_ref` + `note_key` 唯一键定位一条笔记（唯一的并发约束，#1203 后再无其他）
- `expires_at`（BIGINT，毫秒时间戳）为 TTL 唯一权威；read/list 不续期，
  命中过期行时惰性 DELETE

关键字段：

| 字段 | 说明 |
|------|------|
| `id` | 行 ID，`nr_` 前缀 + `Utils.newID(20)` |
| `scope` | 固定 `'run'`（erix 协议），默认由 DDL 填充 |
| `scope_ref` | 稳定 scopeRef，`buildNotesScopeRef(user_id, expert_id)` 派生（`notes-v1:<sha256-24>`），禁用 request_id/run_id |
| `note_key` | 笔记 key（如 `wm_<ts>_<rand>`） |
| `record` | 完整 NoteRecord JSON（erix 协议字段 camelCase；touwaka 扩展字段如 `record_version`/`legacy_metadata` 为 snake_case） |
| `record_version` | 写入指纹，`Utils.newID(20)` 随机串：**列保留、每次写入照常生成新串**，但自 issue #1203 起不再作并发判据（UPDATE/DELETE 均不带版本条件），读回只供调用方对账 |
| `expires_at` | 过期时间（ms），取自 `record.expires_at`（adapter/facade 统一注入）；`NULL` 表示不过期 |
| `created_at` / `updated_at` | 应用侧写入的毫秒时间戳 |

索引：`PRIMARY KEY (id)`，`UNIQUE KEY uk_scope_ref_key (scope_ref, note_key)`，
`KEY idx_expires_at (expires_at)`。

并发语义（issue #1203）：同 key 并发写 = **后写覆盖（LWW）**，端口与存储层都不再做
版本/谱系校验。更新路径 `UPDATE ... WHERE scope_ref = ? AND note_key = ?
AND (expires_at IS NULL OR expires_at > ?)`（已去掉 `AND record_version = ?`）；
影响行数 0 = 没有活行（不存在 / 只剩过期残留 / 刚被并发删除），按原语义落回 INSERT
创建路径，不把「没更到」包装成冲突错误。**唯一键仍是硬约束**（一个 key 一行）：
并发创建竞态撞 `ER_DUP_ENTRY` 且残留的是活行时，显式抛
`NotesStoreError(code: notes_unique_key_conflict)`（旧 `notes_cas_conflict` 已随
CAS 一起退役，错误文案不再提版本）。`record_version` 列继续写，DDL 不变。

访问入口：`lib/notes/db-note-record-store.js`（raw SQL，经 `lib/db.js` 的
`query/getOne/insert/execute`）；不写 Sequelize 模型 API。

### 2. `agent_transcript_rounds`

对应模型：无。与 `agent_rounds` / `chat_tool_calls` 同例，**未注册进
`models/init-models.js`**，访问走裸 SQL；`models/` 为生成产物且禁手改。

引入：issue #1156 决策①与③′（Eric 已拍板，2026-10-09）。erix `RoundRecord`
的 **canonical 存储（引擎面唯一真相）**，取代以 `agent_rounds` 为真相的旧形状。
本阶段（Stage A）**只建表、不接代码**：`lib/llm-kit-adapters/` 与 `lib/agent/`
一行未改，线上行为零变化；`agent_rounds` 冻结不删（作回滚锚），读写切换在 Stage B/C。

列集合（判据：**只有 SQL 真按它筛/排/局部更新，派生列才允许存在**）：

| 字段 | 说明 |
|------|------|
| `id` | 行 ID，`atr_` 前缀 + `Utils.newID`（见下方前缀登记） |
| `request_id` | erix `runId`，即 `chat_requests.request_id` |
| `round_no` | 轮次序号；**同轮可存多行**（引擎行 + `appendUserTurn` 预写行） |
| `dedup_key` | erix `RoundRecord.dedupKey`，**领域身份**；宽度与 `agent_rounds.dedup_key`（已在生产验证）一致 |
| `record_json` | 全量 `RoundRecord` 原样 = 真相，`NOT NULL` |
| `created_at` / `updated_at` | 应用侧写入（DDL 不写 `DEFAULT CURRENT_TIMESTAMP`） |

索引：`PRIMARY KEY (id)`（单列），`UNIQUE KEY uk_atr_dedup_key (dedup_key)`，
`KEY idx_atr_request_round (request_id, round_no)`。

**决不能把 `(request_id, round_no)` 改成 UNIQUE**（决策①）：它是属性不是身份，
同轮两条不同 `dedupKey` 是上游契约要求，而写入侧走 `INSERT IGNORE`，
误建唯一键会**静默丢用户行**。护栏断言见
`tests/llm-kit-adapters/transcript-rounds-ddl.test.mjs`。
同理不建 `messages_json` / `folded_payload_json` / `stop_reason` / `usage` /
`latency_ms` / `folded`（展示面投影，留在 `agent_rounds` 与 `messages` / `chat_tool_calls`）。

### 3. `llm_kit_run_checkpoint`

对应模型：无（同上，裸 SQL）。引入：issue #1156 决策⑥。run 级 snapshot 存档。

| 字段 | 说明 |
|------|------|
| `run_id` | erix `runId`，字符串主键 |
| `snapshot_json` | run 级 snapshot 原样（整份覆盖写），`NOT NULL` |
| `revision` | `BIGINT`，**单 run 单调 CAS** 版本号 |
| `updated_at` | 应用侧写入 |

索引：`PRIMARY KEY (run_id)`。`run-state` 语义继续不实现并接受 `degraded` 诊断。

**上游变化（issue #1323，erix-agent 0.39.0）**：erix 0.33（#838）已退役 run snapshot
（`saveRunSnapshot` / `loadLatestRunSnapshot` 不再是引擎 capability），本表因此是**双重的死表**
（宿主没写方 + 上游没能力）；表仍**保留不 DROP**（零 DDL），`EXPECTED_UNIMPLEMENTED_CAPABILITIES`
清单随之改为 0.39 实测的 recovery 写端口（`appendRecoveryRow` / `clearRecoveryRows`）。

**当前状态（#1249，2026-11-02）：0 行、无写入方、刻意未用。** 复核：`grep -rn "llm_kit_run_checkpoint" lib/ server/`
只有 DDL 与注释（零读写代码），库里该表 0 行。Eric 已裁定走 **B（正式承认 erix 可选 capability
未实现是预期降级并降噪）**：**不补** run-snapshot / run-state 端口、**不动 DDL**——本表**保留**，
退役一张表也是 DDL，未排期（保留的代价是零行零索引开销）。「什么证据出现时这份『预期』不再成立」
的三条触发条件写在 `topics/transcript-observations.md` §8.4。

DDL 双侧：`scripts/upgrade-database.js`（存量库，步骤名含 `#1156 Stage A`）与
`scripts/init-database.js`（新装库基线）逐字段一致，`tests/llm-kit-adapters/transcript-rounds-ddl.test.mjs`
断言两侧不漂移。

### 4. `agent_rounds`（展示面投影；#1227 增行形状生成列）

对应模型：`models/agent_round.js`（sequelize-auto 生成物，禁止手改）。
**未注册进 `models/init-models.js`**，访问走裸 SQL（`lib/llm-kit-adapters/transcript-store.js`）。

引入：issue #1134。写入侧一轮一次 `appendRound`；erix 0.23 起引擎「一条消息一落盘」，
于是**同轮多行**：载体轮行 `<runId>:engine:round:<n>`（无 `kind`/`seq`）+ 消息行
`<runId>:msg:<n>:<seq>`（`kind:"message"` + 轮内递增 `seq`）+ 分片行（再用 `partOf`
指回同一逻辑消息首片行的 `dedupKey`）。行形状的上游定义见 erix-agent
`src/store/message-rows.js` 文件头与 `docs/host-upgrade-guide-0.23.0_cn.md` §2/§6。

issue #1227 把这三个形状字段做成**从 `record_json` 派生的 VIRTUAL 生成列**
（不是写入端多写一列，因此物理上不可能与记录本体漂移；显式写这些列会被服务端拒绝）：

| 字段 | 说明 |
|------|------|
| `kind` | `VARCHAR(16)`，生成列 `JSON_UNQUOTE(JSON_EXTRACT(record_json, '$.kind'))`；消息行为 `'message'`，载体行/种子行为 `NULL` |
| `seq` | `INT`，生成列 `CAST(JSON_EXTRACT(record_json, '$.seq') AS SIGNED)`；消息行轮内序号（从 0 递增），载体行为 `NULL` |
| `part_of` | `VARCHAR(255)`，生成列 `JSON_UNQUOTE(JSON_EXTRACT(record_json, '$.partOf'))`；分片行指回首片行的 `dedup_key`，非分片行为 `NULL` |

索引：`PRIMARY KEY (id)`、`UNIQUE KEY uk_agent_rounds_dedup_key (dedup_key)`、
`KEY idx_agent_rounds_request (request_id)`、`KEY idx_agent_rounds_request_kind (request_id, kind, seq)`
（普通索引：同轮多行合法，绝不许 UNIQUE）。

存量库零回填：生成列在读取时按 `record_json` 现算，`ALTER TABLE ... ADD COLUMN ... AFTER`
只改元数据（列顺序与新建库一致）。回滚 = `DROP INDEX idx_agent_rounds_request_kind` +
`DROP COLUMN part_of, seq, kind`，`record_json` 一个字节不动（这三列不是真相）。
DDL 双侧：`scripts/init-database.js` 基线建表语句与 `scripts/upgrade-database.js` 的
`create agent_rounds table` 步骤逐字段一致（步骤名 `agent_rounds message-row shape columns (#1227)`
只负责给存量库补列）；护栏断言见 `tests/llm-kit-adapters/transcript-rounds-ddl.test.mjs` 与
`tests/llm-kit-adapters/init-database-baseline.test.mjs`。

## ID 前缀登记

主键前缀是**本仓唯一一份前缀账**，运行时载体在 `lib/id.js`（`ID_PREFIXES` + `newId(kind)`）；本节是它的文档镜像，判据钉在 `tests/id-contract.test.mjs`。

- **生成器**：`lib/id.js` 的 `newId(kind)`，未登记的 kind 抛 `TypeError`（「新 id 必带类型前缀」是结构性的，不靠口头记得）。
- **形状**：`<前缀>_<20 字符主体>`；主体 = 时间戳 9（31 进制毫秒，保序）+ 工位 1 + 同毫秒计数 10 = 9+1+10。总长 = 前缀 + `_` + 20，必须 ≤ 列宽 `varchar(32)`，装不下当场抛。
- **工位**：主体第 10 个字符，来自环境变量 `TOUWAKA_ID_SLOT`（缺省 0）。本仓**没有 advisory lock 独占工位**，多实例部署必须逐实例给不同值；撞了后果是主键冲突，唯一性权威始终是数据库约束。
- **id 不承担排序**：这里的「有序」只用于写入局部性与排查可读，排序另用时间列 / 显式 seq，不许让主键兼任排序键。
- **业务 id ≠ 主键**：`tasks.task_id` 是 12 位小写业务码（`server/controllers/task.controller.js:81` 的 `generateTaskId()`，且嵌在 `workspace_path` 里），**不进登记表**；登记的是表主键。同理 `note_record.record_version` 是 LWW 令牌也不是主键。（切片 3 会把这条规矩同步进 `docs/development/coding-standards.md`——本仓**没有** `docs/development/id-convention.md` 这个文件，别去找。）

下表 72 条逐字取自工单 #1326 契约（「落在哪张表.哪一列」列已按主 agent 现验坐标，非盘点阶段二手坐标）。「切换」列记当前形态：`legacy` = 现仍由 `Utils.newID` 生成、切片 3 切 `newId()`；`—` = 待按切换台账逐条落（见契约 §切换规则）。列宽现状（真库 `information_schema` 实查）：<32 的 id 类列共 34 个，其中 32 个属本单加宽范围（清单在 `attachments` / `kb_*` / `departments` / `positions` / `app_tick_run` / `doc_ocr_*` / `mini_app_files` 等，切片 2 落），`app_invoice_mgr_rows.{seller,buyer}_tax_id` 是税号不动。

| 前缀 | kind | 落在哪张表.哪一列 | 切换 |
|------|------|------------------|------|
| `usr` | `user` | `users.id` | 已切 newId(user) |
| `upr` | `user_profile` | `user_profiles.id` | 已切 newId(user_profile) |
| `exp` | `expert` | `experts.id` | 已切 newId(expert) |
| `sol` | `solution` | `solutions.id` | 已切 newId(solution) |
| `tsk` | `task` | `tasks.id` | 已切 newId(task) |
| `top` | `topic` | `topics.id` | 已切 newId(topic) |
| `msg` | `chat_message` | `messages.id`（列宽已 32） | 已切 newId(chat_message) |
| `req` | `chat_request` | `chat_requests.request_id`（64；被 `agent_*.request_id` / `llm_kit_run_checkpoint.run_id` 复制） | 已切 newId(chat_request) |
| `arun` | `agent_run` | 兜底路径：`agent_run_`+20 | 已切 newId(agent_run) |
| `stcl` | `std_cleaning_run` | 兜底路径：standard-mgr 清洗 run | 已切 newId(std_cleaning_run) |
| `prv` | `provider` | `providers.id` | 已切 newId(provider) |
| `mdl` | `ai_model` | `ai_models.id` | 已切 newId(ai_model) |
| `skl` | `skill` | `skills.id` | 已切 newId(skill) |
| `skt` | `skill_tool` | `skill_tools.id` | 已切 newId(skill_tool) |
| `skp` | `skill_parameter` | `skill_parameters.id` | 已切 newId(skill_parameter) |
| `usp` | `user_skill_parameter` | `user_skill_parameters.id` | 已切 newId(user_skill_parameter) |
| `rol` | `role` | `roles.id` | —（唯一生成点在 `scripts/init-database.js`，本切片禁改） |
| `perm` | `permission` | `permissions.id` | —（唯一生成点在 `scripts/init-database.js`，本切片禁改） |
| `dep` | `department` | `departments.id` | 已切 newId(department) |
| `pos` | `position` | `positions.id` | 已切 newId(position) |
| `kb` | `knowledge_base` | `knowledge_bases.id` | 本仓无活跃生成点（登记只为复活时强制走登记表） |
| `kba` | `kb_article` | `kb_articles.id` | 本仓无活跃生成点 |
| `kbs` | `kb_section` | `kb_sections.id` | 本仓无活跃生成点 |
| `kbp` | `kb_paragraph` | `kb_paragraphs.id` | 本仓无活跃生成点 |
| `kbt` | `kb_tag` | `kb_tags.id` | 本仓无活跃生成点 |
| `att` | `attachment` | `attachments.id` | 已切 newId(attachment) |
| `round` | `agent_round` | `agent_rounds.id` | 已切 newId(agent_round) |
| `atr` | `agent_transcript_round` | `agent_transcript_rounds.id` | 已切 newId(agent_transcript_round) |
| `crs` | `cfa_rule_set` | `app_current_feature_rule_sets.id` | 已切 newId(cfa_rule_set) |
| `crg` | `cfa_rule_stage` | `app_current_feature_rule_stages.id` | 已切 newId(cfa_rule_stage) |
| `cmr` | `contract_record` | `contract_v2_main_records.id` | 已切 newId(contract_record) |
| `cct` | `contract_content` | `app_contract_mgr_v2_content.content_id`（UNIQUE） | 已切 newId(contract_content) |
| `elb` | `els_library` | `app_els_libraries.id` | 已切 newId(els_library) |
| `ewd` | `els_word` | `app_els_user_words.id` | 已切 newId(els_word) |
| `esd` | `els_study_day` | `app_els_user_study_days.id` | 已切 newId(els_study_day) |
| `ema` | `els_material` | `app_els_materials.id` | 已切 newId(els_material) |
| `mcs` | `mcp_server` | `mcp_servers.id` | 已切 newId(mcp_server) |
| `mcc` | `mcp_credential` | `mcp_credentials.id` | 已切 newId(mcp_credential) |
| `mtc` | `mcp_tools_cache` | `mcp_tools_cache.id` | 已切 newId(mcp_tools_cache) |
| `doc` | `document` | `documents.id` | 已切 newId(document) |
| `sr` | `doc_source_ref` | `documents.source_ref_id`（UNIQUE `uk_document_source` 成分） | 已切 newId(doc_source_ref) |
| `dr` | `document_revision` | `document_revisions.id` | 已切 newId(document_revision) |
| `dc` | `document_collection` | `document_collections.id` | 已切 newId(document_collection) |
| `dol` | `doc_outline` | `document_outlines.id` | 已切 newId(doc_outline) |
| `chk` | `document_chunk` | `document_chunks.id` | 已切 newId(document_chunk) |
| `dpr` | `doc_process_run` | `doc_process_runs.id` | 已切 newId(doc_process_run) |
| `ocr` | `doc_ocr_result` | `doc_ocr_results.id` | 已切 newId(doc_ocr_result) |
| `oci` | `doc_ocr_image` | `doc_ocr_images.id` | 已切 newId(doc_ocr_image) |
| `dcr` | `doc_compare_run` | `doc_compare_runs.id` | 已切 newId(doc_compare_run) |
| `dt` | `doc_tag` | `doc_tags.id` | 本仓无活跃生成点 |
| `dbi` | `doc_binding` | `app_doc_bindings.id` | 已切 newId(doc_binding) |
| `mapp` | `mini_app` | `mini_apps.id`（`data.id \|\| 生成`：外部给了就用外部） | 已切 newId(mini_app)（外部值优先） |
| `mar` | `mini_app_row` | `mini_app_rows.id`（`clientRecordId \|\| 生成`） | 已切 newId(mini_app_row)（外部值优先） |
| `maf` | `mini_app_file` | `mini_app_files.id` | 已切 newId(mini_app_file) |
| `arec` | `app_record` | `app_invoice_mgr_records.id` / `app_contract_mgr_records.id` 等自治表 | 已切 newId(app_record)（外部值优先） |
| `ast` | `app_state` | `app_state.id` | 已切 newId(app_state) |
| `arh` | `app_row_handler` | `app_row_handlers.id` | 已切 newId(app_row_handler) |
| `acr` | `app_clock_registry` | `app_clock_registry.id` | 已切 newId(app_clock_registry) |
| `tkr` | `app_tick_run` | `app_tick_run.id` | 已切 newId(app_tick_run)（⚠ 前缀用 `tkr`，不复用已占用的 `atr`） |
| `tkl` | `app_tick_log` | `app_tick_log.id` | 已切 newId(app_tick_log) |
| `ent` | `app_enterprise` | `app_enterprise.id` | 已切 newId(app_enterprise) |
| `nr` | `note_record` | `note_record.id` | 已切 newId(note_record) |
| `std` | `standard` | `app_standard.id` | 已切 newId(standard) |
| `sra` | `standard_ref_anchor` | `app_standard_ref_anchor.id` | 已切 newId(standard_ref_anchor) |
| `ans` | `anchored_section` | `app_standard_anchored_section.id` | 已切 newId(anchored_section) |
| `cno` | `contract_org_node` | `contract_v2_org_nodes.id` | 已切 newId(contract_org_node) |
| `crow` | `contract_row` | `contract_v2_versions.row_id` / `app_contract_mgr_v2_rows.row_id` / `app_doc_bindings.row_id`（一个 id 落三张表） | 已切 newId(contract_row)（一次生成三表复用） |
| `cvv` | `contract_version` | `contract_v2_versions.id` | 已切 newId(contract_version) |
| `enb` | `els_notebook` | `app_els_notebooks.id` | 已切 newId(els_notebook) |
| `erv` | `els_review` | `app_els_user_reviews.id` | 已切 newId(els_review) |
| `esp` | `els_preference` | `app_els_user_preferences.id` | 已切 newId(els_preference) |
| `muc` | `mcp_user_credential` | `mcp_user_credentials.id` | 已切 newId(mcp_user_credential) |

### 不许登记（`newId()` 管不到，登记反而误导）

- **AUTO_INCREMENT 主键**（真库 `information_schema` 实查，就这 6 列）：`attachment_token.id`、`invitations.id`、`invitation_usages.id`、`system_settings.id`、`task_token.id`、`task_token_access_log.id`。
- **`chat_tool_calls.tool_use_id`**：表主键，值来自 provider，不由本仓生成（该表**没有** `id` 列）。
- **`expert_skills`**：无 `id` 列，真库主键实查是 `expert_id + skill_id` 复合主键（`lib/db.js:952` 与 `server/controllers/skill.controller.js:779` 传进去的 `id` 被 Sequelize strict 静默丢弃 ⇒ 它们不是生成点）。
- **记忆子系统**：本仓**没有 `memory_*` 表**（DDL 与真库都零命中）。`lib/memory-system.js` 的 `generateTopicId()`（`:1456`）在生产路径上有 3 个调用者（`:362` / `:704` / `:912`），它产的 id 经 `lib/db.js:615 createTopic()` 落进 **`topics.id`** ⇒ 复用 `topic` kind，不单独登记。

### 保留 `Utils.newID` 的内存前缀（非表主键，`lib/utils.js` 继续产）

`evt_` / `run_` / `root_run_` / `child_run_` / `cfa_`（内存前缀），以及 SSE 首帧的 `msg_` + `Utils.newID(10)`（`lib/chat-service.js`，message_id，不落库）。另：`note_record.record_version` 是 LWW 写入令牌（issue #1203 起不再作并发判据，读回仅供调用方对账），**不是主键**，保留 `Utils.newID(20)`，不进登记表。这些都走 `Utils.newID`，与登记表不撞名。

### 非表主键命名空间（保留历史条目，登记以避免前缀碰撞）

| 前缀 | 用途 | 生成位置 |
|------|------|----------|
| `wm_` | Notes 笔记 key（工作记忆临时笔记，宿主 facade 写入） | `lib/psyche/psyche-manager.js`（`wm_<ts>_<random>`） |
| `notes-v1:` | Notes scopeRef 命名空间（`buildNotesScopeRef(user_id, expert_id)` 派生 `notes-v1:<sha256-24>`，禁用 request_id/run_id） | `lib/notes/notes-policy.js` |
| `tc_` | `chat_tool_calls` 关联实体 ID 预留（表主键为 provider call id `tool_use_id`，无前缀；`tc_` 预留给派生消息/聚合行的关联 ID，非表主键） | erix adaptor 写入侧（`tc_` + `Utils.newID`） |
| `lsn_` | `memory_lesson.id`（记忆 lesson/pattern 行 ID，**设计中未落地**，见 `topics/memory/memory-model.md`） | 设计稿（实现时落 `lib/memory-lesson/`） |
