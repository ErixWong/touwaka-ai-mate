/**
 * issue #1332 五-b：⑤ `doc platform core tables rebuild v2` 的连库验收测试（方案 B‴）。
 *
 * 对应《FIVE-DOC-REBUILD-PLAN.md》「三、验收判据」：
 *   T1 = 判据 2 + V1（写入路径回归）+ V2（零破坏守卫）+ V4（幂等）
 *   T2 = 判据 3 / V3（半途态：8 条 FK 被旧 ⑤ 拆掉后必须全回来）
 *   T3 = 判据 1（全新安装：init Failed 0 ⇒ dry-run Pending 0、⑤ skipped、fk_binding_revision 在）
 *   T4 = 判据 4（孤儿 outline_id 不阻塞 / 同列错规则 FK 修复 / 同名错定义索引拆重建）
 *   T4c = 同名错定义索引（uk_revision_seq 非唯一冒充唯一）⇒ 按名 DROP 再按规格重建
 *   M1  = fkRelationshipPresent 的 NO ACTION≡RESTRICT 归一回归（评审必修：init 建表原文
 *         fk_position_department 是 RESTRICT，#1326 清单规格是 NO ACTION，不归一则全新
 *         安装库上 widen #1326 永久 pending）
 *   D1–D4 = issue #1332 five-d（copilot 对已合并 PR #1337 的 2 条必修）的连库回归：
 *     D1 = 必修 1（前半）：from_line 列已存在但 NOT NULL（类型一致）⇒ check false ⇒
 *          migrate 放宽为 NULL ⇒ check true，且数据不丢（旧实现按列名 hasColumn 跳过 ⇒ 永不收敛）。
 *     D2 = 必修 1（判据 10「只许扩宽，收窄必须显式失败」）：from_line 是 BIGINT（类型不一致）
 *          ⇒ migrate 抛显式错误（消息点明列名/现有类型/规格类型/收窄不许自动），列类型原样不动。
 *     D3 = 必修 2：chunk_type 为 ENUM('paragraph','chunk','custom') NOT NULL 且有 'custom' 行
 *          ⇒ 放宽可空必须保留现有 COLUMN_TYPE / COLUMN_COMMENT / 行数据（旧实现硬编码
 *          ENUM('paragraph','chunk') + 硬编码注释：严格模式 Data truncated，非严格静默截断）。
 *     D4 = 必修 1（后半）：content 列缺失 ⇒ migrate 走 ADD COLUMN … LONGTEXT NULL（旧实现
 *          直接 MODIFY ⇒ Unknown column 'content'）。
 *     D5 = issue #1332 five-e 可选 5（前半）：content 是**族外**类型（INT）⇒ check false ⇒
 *          migrate 抛显式错误（消息含 content 与文本/字符族语义），列形状原样不动、零 DDL。
 *          （取证边界：工单举例的 JSON 在本机 MariaDB 11.7 不可用——JSON 是 longtext 别名，
 *          INFORMATION_SCHEMA 报 COLUMN_TYPE=longtext，落在族内；工单同句允许的 INT 才是真族外。）
 *     D6 = issue #1332 five-e 可选 5（后半）：content 是 LONGTEXT NOT NULL（族内、仅可空性不符）
 *          ⇒ check false ⇒ migrate 发 MODIFY COLUMN content LONGTEXT NULL ⇒ check true、
 *          列变 longtext+YES、数据不丢、二次 migrate 零 DDL。
 *
 * 断言按 **B‴ 的新行为**写（非破坏补齐：不 DROP TABLE / 不 DROP FK / 不开 FOREIGN_KEY_CHECKS=0、
 * 数据一行不丢、chunk_type 保留但改可空、缺什么补什么、幂等重跑零 DDL）。在旧实现（DROP+CREATE
 * 重建 7 张表）上本文件会红，这是预期，不是本测试的 bug。
 *
 * 门控（红线）：只有 `DB_NAME` 在演练库白名单（touwaka_verify1332v / touwaka_verify1332f /
 * touwaka_verify1332）**且** 环境里有 `DB_PASSWORD` 才真跑；否则**整档 skip 且 exit 0**。
 * 另需 root 凭据（默认读 /home/eric/.config/mcp/creds/mariadb.root-password，可用
 * DB_ROOT_PASSWORD / DB_ROOT_USER 覆盖）建/删两棵隔离库；拿不到 root 凭据时同样整档 skip。
 * `touwaka_mate` 只读：本文件从不以它为目标库（门控挡住）。
 *
 * 跑法（有库）：
 *   export DB_HOST=127.0.0.1 DB_PORT=3306 DB_USER=touwaka DB_PASSWORD=... \
 *     DB_NAME=touwaka_verify1332v
 *   node --test tests/llm-kit-adapters/upgrade-doc-rebuild-v2.test.mjs
 * 无库：直接 `node --test tests/llm-kit-adapters/upgrade-doc-rebuild-v2.test.mjs` ⇒ 全 skip、exit 0。
 *
 * 隔离库：本文件自建自删 `touwaka_verify1332v`（v1 fixture 库）与 `touwaka_verify1332f`
 * （全新安装库）；`touwaka_verify1332` 只在门控白名单里出现，本文件不写它。
 *
 * 取证边界注：T4b 的「错规则 FK」用例采用 `app_doc_bindings.current_revision_id →
 * document_revisions.id`（目标 SET NULL，注入成 CASCADE）而不是工单举例的
 * `doc_document_tags.document_id`（目标 CASCADE，注入成 SET NULL）——实证 MariaDB 11.7 对
 * NOT NULL 子列上 ON DELETE SET NULL 直接 errno 150 拒建（本 worktree 现机验证），该形状在
 * 任何库里都造不出来；验收判据 4 要钉的是「同列错规则 ⇒ check false ⇒ 按列 DROP 再按规则 ADD」，
 * 用可空列注入错规则与用非空列注入错规则是同一判据。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import {
  MIGRATIONS,
  fkRelationshipPresent,
  normalizeColumnType,
  DOC_REBUILD_FKS,
  collectFkTargetNotices,
  formatFkTargetNotices,
} from '../../scripts/upgrade-database.js';
import { assertTestDatabase } from '../helpers/test-db-guard.mjs';

// ==================== 门控 ====================

const DB_NAME = process.env.DB_NAME || '';
// 连库测会真的 DROP/CREATE DATABASE，所以白名单只放本单专属的演练库。
// touwaka_verify1332v = v1 fixture 库；touwaka_verify1332f = 全新安装库；
// touwaka_verify1332 只是合法的目标库名（本文件不会写它）。
const DRILL_DATABASES = ['touwaka_verify1332v', 'touwaka_verify1332f', 'touwaka_verify1332'];
const FIXTURE_DB = 'touwaka_verify1332v';
const FRESH_DB = 'touwaka_verify1332f';

const DB_HOST = process.env.DB_HOST || '127.0.0.1';
const DB_PORT = Number(process.env.DB_PORT || 3306);
const DB_USER = process.env.DB_USER || 'touwaka';

const DB_ENABLED = DRILL_DATABASES.includes(DB_NAME) && Boolean(process.env.DB_PASSWORD);

const ROOT_USER = process.env.DB_ROOT_USER || 'root';
const ROOT_PASSWORD = (process.env.DB_ROOT_PASSWORD
  || (() => {
    try {
      return readFileSync('/home/eric/.config/mcp/creds/mariadb.root-password', 'utf8').trim();
    } catch {
      return '';
    }
  })());

// root 凭据缺失时 DB_ENABLED 仍可能为 true，但没有 root 就造不出隔离库——这时也整档 skip
// （只收紧、不放宽：skip 条件比工单门控多，不会让非演练环境误真跑）。
const SKIP = !DB_ENABLED
  ? `连库测需要 DB_NAME ∈ ${DRILL_DATABASES.join('/')} 且 DB_PASSWORD 存在（当前 DB_NAME=${DB_NAME || '未设置'}，DB_PASSWORD=${process.env.DB_PASSWORD ? '有' : '无'}）`
  : (!ROOT_PASSWORD
    ? '缺少 root 凭据（/home/eric/.config/mcp/creds/mariadb.root-password 或 DB_ROOT_PASSWORD），建不出隔离库'
    : false);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INIT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'init-database.js');
const UPGRADE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'upgrade-database.js');

/** ⑤ 的精确步骤名（合入 B‴ 后名字不变；退役前不允许改名）。惰性取，保证无库 import 零副作用。 */
function stepRebuildV2() {
  const step = MIGRATIONS.find((m) => m.name === 'doc platform core tables rebuild v2');
  assert.ok(step, '缺少迁移步骤：doc platform core tables rebuild v2');
  return step;
}

// ==================== v1 fixture DDL（当前 master 213c259 的 create 原文，逐字拷贝） ====================
// documents / document_revisions / doc_ocr_results / doc_ocr_images：scripts/upgrade-database.js
//   的 `documents table create`（:2135）/ `document_revisions table create`（:2170）/
//   `doc_ocr_results table create`（:2207）/ `doc_ocr_images table create`（:2258）的 CREATE 原文。
// document_chunks：**v1 形状**（:2304-2330 原文：chunk_type ENUM NOT NULL 无默认值、metadata、
//   content TEXT、无 outline_id/from_line/to_line/text_hash/byte_count、无 idx_chunk_outline）。
//   B‴ 合入后 create 步骤会改 v2 形状，所以这里必须是**字面量**，不能改为调用 create 步骤。
// doc_document_tags / doc_compare_runs / doc_compare_items / app_doc_bindings：:2358 / :2381 /
//   :2411 / :2442 的原文（app_doc_bindings 的 v1 形状**没有** fk_binding_revision）。

const DDL_V1_DOCUMENTS = `
  CREATE TABLE documents (
    id VARCHAR(32) NOT NULL COMMENT '文档ID',
    collection_id VARCHAR(32) NOT NULL COMMENT '所属文档集合ID',
    current_revision_id VARCHAR(32) NULL COMMENT '当前版本ID',
    doc_type ENUM('knowledge','contract','department_doc','standard') NOT NULL COMMENT '文档类型',
    source_system VARCHAR(50) NOT NULL COMMENT '来源系统',
    source_ref_id VARCHAR(32) NOT NULL COMMENT '来源主键',
    title VARCHAR(500) NOT NULL COMMENT '文档标题',
    processing_status ENUM('pending_ocr','ocr_processing','pending_clean','pending_outline','pending_chunk','pending_embedding','ready','error') NOT NULL DEFAULT 'pending_ocr' COMMENT '处理状态',
    processing_error_code VARCHAR(64) NULL COMMENT '错误码',
    processing_error_message TEXT NULL COMMENT '错误信息',
    processing_retry_count INT NOT NULL DEFAULT 0 COMMENT '重试次数',
    processing_updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '处理状态更新时间',
    metadata JSON NULL COMMENT '扩展字段',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uk_document_source (source_system, source_ref_id),
    INDEX idx_document_collection (collection_id),
    INDEX idx_document_current_revision (current_revision_id),
    INDEX idx_document_processing (processing_status, processing_updated_at),
    INDEX idx_document_type_status (doc_type, processing_status),
    CONSTRAINT fk_document_collection FOREIGN KEY (collection_id) REFERENCES document_collections(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='文档主表'
`;

const DDL_V1_DOCUMENT_REVISIONS = `
  CREATE TABLE document_revisions (
    id VARCHAR(32) NOT NULL COMMENT '版本ID',
    document_id VARCHAR(32) NOT NULL COMMENT '所属文档ID',
    revision_no INT NOT NULL COMMENT '机器版号',
    revision_label VARCHAR(20) NULL COMMENT '展示版号(v1.0)',
    revision_status ENUM('draft','review','approved','effective','expired','archived') NOT NULL DEFAULT 'draft' COMMENT '版本状态',
    is_current TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否当前版本',
    effective_from DATE NULL COMMENT '生效日期',
    effective_to DATE NULL COMMENT '废止日期(NULL=长期有效)',
    change_summary TEXT NULL COMMENT '变更摘要',
    created_by VARCHAR(32) NOT NULL COMMENT '创建者ID',
    approved_by VARCHAR(32) NULL COMMENT '审批者ID',
    approved_at DATETIME NULL COMMENT '审批时间',
    diff_status ENUM('pending','processing','ready','error') NOT NULL DEFAULT 'pending' COMMENT '版本差异状态(旁路)',
    metadata JSON NULL COMMENT '扩展字段',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uk_revision_document_id (document_id, id),
    UNIQUE KEY uk_document_revision_no (document_id, revision_no),
    INDEX idx_revision_document_current (document_id, is_current),
    INDEX idx_revision_status (revision_status),
    INDEX idx_revision_diff_status (diff_status),
    CONSTRAINT fk_revision_document FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE,
    CONSTRAINT ck_revision_effective_date CHECK (effective_to IS NULL OR effective_to >= effective_from)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='文档历史版本'
`;

const DDL_V1_DOC_OCR_RESULTS = `
  CREATE TABLE doc_ocr_results (
    id VARCHAR(32) NOT NULL COMMENT 'OCR结果ID',
    document_id VARCHAR(32) NOT NULL COMMENT '文档ID',
    revision_id VARCHAR(32) NOT NULL COMMENT '文档版本ID',
    provider VARCHAR(64) NOT NULL DEFAULT 'mineru' COMMENT 'OCR供应方标识',
    task_id VARCHAR(128) NULL COMMENT '上游任务ID',
    status ENUM('pending','processing','completed','failed') NOT NULL DEFAULT 'pending' COMMENT 'OCR阶段归一化状态',
    progress INT NOT NULL DEFAULT 0 COMMENT 'OCR进度百分比',
    main_markdown_attachment_id VARCHAR(32) NULL COMMENT '平台主markdown附件ID',
    raw_result_attachment_id VARCHAR(32) NULL COMMENT 'OCR原始结果附件ID',
    deliverables_manifest_attachment_id VARCHAR(32) NULL COMMENT '交付物清单附件ID',
    middle_json_attachment_id VARCHAR(32) NULL COMMENT 'middle_json附件ID',
    content_list_attachment_id VARCHAR(32) NULL COMMENT 'content_list附件ID',
    content_list_v2_attachment_id VARCHAR(32) NULL COMMENT 'content_list_v2附件ID',
    model_json_attachment_id VARCHAR(32) NULL COMMENT 'model_json附件ID',
    image_manifest_attachment_id VARCHAR(32) NULL COMMENT 'image_manifest附件ID',
    image_count INT NOT NULL DEFAULT 0 COMMENT '图片数量',
    line_count INT NOT NULL DEFAULT 0 COMMENT '主markdown行数',
    error_code VARCHAR(64) NULL COMMENT '错误码',
    error_message TEXT NULL COMMENT '错误信息',
    started_at DATETIME NULL COMMENT '开始时间',
    completed_at DATETIME NULL COMMENT '结束时间',
    metadata JSON NULL COMMENT '轻量追溯信息',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    INDEX idx_doc_ocr_result_document (document_id, revision_id),
    INDEX idx_doc_ocr_result_status (status, updated_at),
    INDEX idx_doc_ocr_result_task (provider, task_id),
    CONSTRAINT fk_doc_ocr_result_document FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE,
    CONSTRAINT fk_doc_ocr_result_revision FOREIGN KEY (revision_id) REFERENCES document_revisions(id) ON DELETE CASCADE,
    CONSTRAINT fk_doc_ocr_result_main_markdown_attachment FOREIGN KEY (main_markdown_attachment_id) REFERENCES attachments(id) ON DELETE SET NULL,
    CONSTRAINT fk_doc_ocr_result_raw_result_attachment FOREIGN KEY (raw_result_attachment_id) REFERENCES attachments(id) ON DELETE SET NULL,
    CONSTRAINT fk_doc_ocr_result_deliverables_manifest_attachment FOREIGN KEY (deliverables_manifest_attachment_id) REFERENCES attachments(id) ON DELETE SET NULL,
    CONSTRAINT fk_doc_ocr_result_middle_json_attachment FOREIGN KEY (middle_json_attachment_id) REFERENCES attachments(id) ON DELETE SET NULL,
    CONSTRAINT fk_doc_ocr_result_content_list_attachment FOREIGN KEY (content_list_attachment_id) REFERENCES attachments(id) ON DELETE SET NULL,
    CONSTRAINT fk_doc_ocr_result_content_list_v2_attachment FOREIGN KEY (content_list_v2_attachment_id) REFERENCES attachments(id) ON DELETE SET NULL,
    CONSTRAINT fk_doc_ocr_result_model_json_attachment FOREIGN KEY (model_json_attachment_id) REFERENCES attachments(id) ON DELETE SET NULL,
    CONSTRAINT fk_doc_ocr_result_image_manifest_attachment FOREIGN KEY (image_manifest_attachment_id) REFERENCES attachments(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='OCR阶段结果表'
`;

const DDL_V1_DOC_OCR_IMAGES = `
  CREATE TABLE doc_ocr_images (
    id VARCHAR(32) NOT NULL COMMENT 'OCR图片关系ID',
    ocr_result_id VARCHAR(32) NOT NULL COMMENT 'OCR结果ID',
    attachment_id VARCHAR(32) NOT NULL COMMENT '图片附件ID',
    filename VARCHAR(255) NULL COMMENT '原始文件名',
    media_type VARCHAR(100) NOT NULL COMMENT 'MIME类型',
    sort_order INT NOT NULL DEFAULT 0 COMMENT '排序',
    referenced_in_markdown TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否在markdown中被引用',
    markdown_path VARCHAR(500) NULL COMMENT 'markdown中的原始引用路径',
    line_number INT NULL COMMENT '引用所在行号',
    start_offset INT NULL COMMENT '起始偏移',
    end_offset INT NULL COMMENT '结束偏移',
    alt_text VARCHAR(500) NULL COMMENT 'alt文本',
    description TEXT NULL COMMENT '图片描述',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    INDEX idx_doc_ocr_image_result (ocr_result_id, sort_order),
    INDEX idx_doc_ocr_image_attachment (attachment_id),
    CONSTRAINT fk_doc_ocr_image_result FOREIGN KEY (ocr_result_id) REFERENCES doc_ocr_results(id) ON DELETE CASCADE,
    CONSTRAINT fk_doc_ocr_image_attachment FOREIGN KEY (attachment_id) REFERENCES attachments(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='OCR图片关系表'
`;

/** v1 形状：chunk_type NOT NULL 无默认值 / content TEXT / metadata / 无 5 个新列 / 无 fk_chunk_outline */
const DDL_V1_DOCUMENT_CHUNKS = `
  CREATE TABLE document_chunks (
    id VARCHAR(32) NOT NULL COMMENT '分段ID',
    revision_id VARCHAR(32) NOT NULL COMMENT '所属版本ID',
    chunk_type ENUM('paragraph','chunk') NOT NULL COMMENT '分段类型(两层结构)',
    title VARCHAR(500) NULL COMMENT '标题',
    content TEXT NULL COMMENT '内容',
    seq INT NOT NULL DEFAULT 0 COMMENT '顺序号',
    embedding_vector VECTOR(1536) NULL COMMENT '向量数据',
    embedding_status ENUM('pending','processing','ready','error') NOT NULL DEFAULT 'pending' COMMENT '向量状态',
    embedding_model_id VARCHAR(32) NULL COMMENT '向量模型ID',
    embedded_at DATETIME NULL COMMENT '向量生成时间',
    token_count INT NULL COMMENT 'Token数',
    metadata JSON NULL COMMENT '扩展字段',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uk_revision_seq (revision_id, seq),
    INDEX idx_chunk_revision (revision_id),
    INDEX idx_chunk_emb_status (embedding_status),
    CONSTRAINT fk_chunk_revision FOREIGN KEY (revision_id) REFERENCES document_revisions(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='文档分段'
`;

const DDL_V1_DOC_DOCUMENT_TAGS = `
  CREATE TABLE doc_document_tags (
    id VARCHAR(32) NOT NULL COMMENT '关联ID',
    document_id VARCHAR(32) NOT NULL COMMENT '文档ID',
    tag_id VARCHAR(32) NOT NULL COMMENT '标签ID',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE INDEX idx_doc_tag (document_id, tag_id),
    INDEX idx_doc_document (document_id),
    INDEX idx_doc_tag_id (tag_id),
    CONSTRAINT fk_doctag_document FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE,
    CONSTRAINT fk_doctag_tag FOREIGN KEY (tag_id) REFERENCES doc_tags(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='文档标签关联表'
`;

const DDL_V1_DOC_COMPARE_RUNS = `
  CREATE TABLE doc_compare_runs (
    id VARCHAR(32) NOT NULL COMMENT '比对任务ID',
    document_id VARCHAR(32) NOT NULL COMMENT '文档ID',
    base_version_id VARCHAR(32) NOT NULL COMMENT '基准版本ID',
    target_version_id VARCHAR(32) NOT NULL COMMENT '目标版本ID',
    status ENUM('pending', 'processing', 'completed', 'failed') NOT NULL DEFAULT 'pending' COMMENT '任务状态',
    summary_json JSON NULL COMMENT '比对摘要',
    model_info JSON NULL COMMENT '使用的模型信息',
    duration_ms INT NULL COMMENT '执行时长(ms)',
    created_by VARCHAR(32) NOT NULL COMMENT '创建者ID',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    INDEX idx_doc_status (document_id, status),
    INDEX idx_versions (base_version_id, target_version_id),
    CONSTRAINT fk_comp_runs_document FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE,
    CONSTRAINT fk_comp_runs_base_rev FOREIGN KEY (base_version_id) REFERENCES document_revisions(id) ON DELETE CASCADE,
    CONSTRAINT fk_comp_runs_target_rev FOREIGN KEY (target_version_id) REFERENCES document_revisions(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='比对任务表'
`;

const DDL_V1_DOC_COMPARE_ITEMS = `
  CREATE TABLE doc_compare_items (
    id VARCHAR(32) NOT NULL COMMENT '比对明细ID',
    run_id VARCHAR(32) NOT NULL COMMENT '比对任务ID',
    base_unit_id VARCHAR(32) NULL COMMENT '基准内容单元ID',
    target_unit_id VARCHAR(32) NULL COMMENT '目标内容单元ID',
    change_type ENUM('identical', 'modified', 'semantic_change', 'added', 'removed') NOT NULL COMMENT '变更类型',
    summary TEXT NULL COMMENT '变更摘要',
    risk_level ENUM('none', 'low', 'medium', 'high') NULL COMMENT '风险等级',
    key_changes_json JSON NULL COMMENT '关键变更',
    evidence_unit_ids_json JSON NULL COMMENT '依据内容单元IDs',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    INDEX idx_run (run_id),
    INDEX idx_change_type (run_id, change_type),
    INDEX idx_base_unit (base_unit_id),
    INDEX idx_target_unit (target_unit_id),
    CONSTRAINT fk_comp_items_run FOREIGN KEY (run_id) REFERENCES doc_compare_runs(id) ON DELETE CASCADE,
    CONSTRAINT fk_comp_items_base_chunk FOREIGN KEY (base_unit_id) REFERENCES document_chunks(id) ON DELETE SET NULL,
    CONSTRAINT fk_comp_items_target_chunk FOREIGN KEY (target_unit_id) REFERENCES document_chunks(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='比对结果明细表'
`;

/** v1 形状：只有 fk_binding_document，**没有** fk_binding_revision（B1 指出的、过去只由 ⑤ 维护） */
const DDL_V1_APP_DOC_BINDINGS = `
  CREATE TABLE app_doc_bindings (
    id VARCHAR(32) NOT NULL COMMENT '绑定ID',
    app_id VARCHAR(32) NOT NULL COMMENT 'App ID',
    row_id VARCHAR(32) NOT NULL COMMENT 'App行ID',
    document_id VARCHAR(32) NOT NULL COMMENT '文档ID',
    current_revision_id VARCHAR(32) NULL COMMENT '当前版本ID',
    binding_status ENUM('active','archived') NOT NULL DEFAULT 'active' COMMENT '绑定状态',
    metadata JSON NULL COMMENT '扩展字段',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uk_app_row (app_id, row_id),
    INDEX idx_document (document_id),
    INDEX idx_revision (current_revision_id),
    INDEX idx_status (binding_status),
    CONSTRAINT fk_binding_document FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='App文档绑定表'
`;

// ==================== 通用 helper ====================

function quoteIdent(name) {
  assert.ok(/^[A-Za-z0-9_]+$/.test(name), `非法标识符：${name}`);
  return `\`${name}\``;
}

async function openRoot() {
  return mysql.createConnection({ host: DB_HOST, port: DB_PORT, user: ROOT_USER, password: ROOT_PASSWORD });
}

async function openDrillDb(database) {
  // 双保险：建连前硬断言靶库在演练库白名单里（红线：绝不碰 touwaka_mate）。
  assertTestDatabase(database, { allowedDatabases: DRILL_DATABASES });
  return mysql.createConnection({
    host: DB_HOST, port: DB_PORT, user: DB_USER, password: process.env.DB_PASSWORD, database,
  });
}

async function recreateIsolatedDb(rootConn, database) {
  assertTestDatabase(database, { allowedDatabases: DRILL_DATABASES });
  await rootConn.execute(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`);
  await rootConn.execute(
    `CREATE DATABASE ${quoteIdent(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  // 演练用户可能尚未存在（全新机器）；已存在时 IF NOT EXISTS 是 no-op，不会重置密码。
  // 用 query()（客户端转义占位符）而非 prepared execute——DDL 里的 ? 占位符 MariaDB 不保证支持。
  await rootConn.query(`CREATE USER IF NOT EXISTS ?@'%' IDENTIFIED BY ?`, [DB_USER, process.env.DB_PASSWORD]);
  await rootConn.query(`GRANT ALL PRIVILEGES ON ${quoteIdent(database)}.* TO ?@'%'`, [DB_USER]);
  await rootConn.execute('FLUSH PRIVILEGES');
}

async function dropIsolatedDb(rootConn, database) {
  try {
    assertTestDatabase(database, { allowedDatabases: DRILL_DATABASES });
    await rootConn.execute(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`);
  } catch {
    /* 清理尽力而为：靶库名已过白名单硬断言，drop 失败不改变测试结论 */
  }
}

/**
 * V2 零破坏守卫（判据 6）：把连接包一层代理，记录 execute/query 的全部 SQL。
 * 出现 DROP TABLE / DROP FOREIGN KEY / FOREIGN_KEY_CHECKS=0（含 SESSION/GLOBAL/@@ 前缀的超集）即红。
 */
function guardConnection(conn, sqlLog) {
  return new Proxy(conn, {
    get(target, prop) {
      if (prop === 'execute' || prop === 'query') {
        return async (sql, ...rest) => {
          sqlLog.push(typeof sql === 'string' ? sql : String(sql?.sql ?? sql));
          return target[prop](sql, ...rest);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const DESTRUCTIVE_PATTERNS = [
  { re: /^\s*DROP\s+TABLE/i, label: 'DROP TABLE' },
  { re: /DROP\s+FOREIGN\s+KEY/i, label: 'DROP FOREIGN KEY' },
  { re: /FOREIGN_KEY_CHECKS\s*=\s*0/i, label: 'SET FOREIGN_KEY_CHECKS = 0' },
];

function assertNoDestructiveSql(sqlLog, label) {
  const violations = sqlLog
    .filter((sql) => DESTRUCTIVE_PATTERNS.some(({ re }) => re.test(sql)))
    .map((sql) => sql.replace(/\s+/g, ' ').slice(0, 160));
  assert.deepEqual(
    violations,
    [],
    `${label}：B‴ 是非破坏补齐，出现下列任一 SQL 即违反判据 6（零破坏守卫）：${violations.join(' | ') || '无'}`,
  );
}

const DDL_RE = /^\s*(ALTER|CREATE|DROP|TRUNCATE|RENAME)\b/i;
function isDdlSql(sql) {
  return DDL_RE.test(sql);
}

async function scalar(conn, sql, params = []) {
  const [rows] = await conn.execute(sql, params);
  return Number(Object.values(rows[0])[0]);
}

async function tableExists(conn, database, table) {
  return (await scalar(
    conn,
    'SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
    [database, table],
  )) > 0;
}

/** 列清单（迁移前形状用）；列类型走**实现导出的** normalizeColumnType 归一（#1332 five 评审
 * 可选 4：测试不再自持一份内联正则副本，防与实现漂移；小写 + 去整型显示宽度）。 */
async function columnsOf(conn, database, table) {
  const [rows] = await conn.execute(
    `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
     ORDER BY ORDINAL_POSITION`,
    [database, table],
  );
  return rows.map((r) => ({
    name: r.COLUMN_NAME,
    type: normalizeColumnType(r.COLUMN_TYPE),
    nullable: r.IS_NULLABLE,
  }));
}

/** 列**原文**形状（COLUMN_TYPE / IS_NULLABLE / COLUMN_COMMENT 逐字、不归一）：D2 要钉
 * 「列类型没被改动」（MariaDB 报 bigint(20)）、D3 要钉「ENUM 取值域与注释保留」，
 * columnsOf 的归一副本会抹掉这两件事的判别力，这里走 INFORMATION_SCHEMA 原文。 */
async function columnMeta(conn, database, table, column) {
  const [rows] = await conn.execute(
    `SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_COMMENT
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [database, table, column],
  );
  assert.equal(rows.length, 1, `列 ${table}.${column} 不在（fixture 没造出来？）`);
  return rows[0];
}

async function indexDef(conn, database, table, indexName) {
  const [rows] = await conn.execute(
    `SELECT NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
     FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ?
     ORDER BY SEQ_IN_INDEX`,
    [database, table, indexName],
  );
  if (rows.length === 0) return null;
  return { unique: Number(rows[0].NON_UNIQUE) === 0, columns: rows.map((r) => r.COLUMN_NAME) };
}

/**
 * 全库 FK 关系清单（按列对 + 删除规则核，不按约束名——约束名跨库可能不同）。
 * 复合 FK 会展开成每列一条（与 KEY_COLUMN_USAGE 语义一致）。
 */
async function collectFks(conn, database) {
  const [rows] = await conn.execute(
    `SELECT k.TABLE_NAME AS t, k.COLUMN_NAME AS c, k.CONSTRAINT_NAME AS n,
            k.REFERENCED_TABLE_NAME AS rt, k.REFERENCED_COLUMN_NAME AS rc, r.DELETE_RULE AS rule
     FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
     JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r
       ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
     WHERE k.CONSTRAINT_SCHEMA = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL`,
    [database],
  );
  return rows;
}

function fksOnColumn(fks, table, column) {
  return fks.filter((f) => f.t === table && f.c === column);
}

/** 列对 + 引用列 + 删除规则都在 ⇒ 该目标 FK 就位（名字不核）。 */
function assertFkSatisfied(fks, spec, label = '') {
  const hit = fksOnColumn(fks, spec.table, spec.column)
    .find((f) => f.rt === spec.refTable && f.rc === spec.refColumn && f.rule === spec.deleteRule);
  assert.ok(
    hit,
    `${label}FK ${spec.table}(${spec.column}) → ${spec.refTable}(${spec.refColumn}) ${spec.deleteRule} 未就位；`
    + `实际同列 FK：${JSON.stringify(fksOnColumn(fks, spec.table, spec.column))}`,
  );
  return hit;
}

async function dropFkByColumnPair(conn, table, column, note) {
  const fks = await collectFks(conn, await currentDb(conn));
  const targets = fksOnColumn(fks, table, column);
  assert.ok(targets.length >= 1, `${note}：预期 ${table}(${column}) 上已有 FK，实际没有，fixture 造错了`);
  for (const fk of targets) {
    await conn.execute(`ALTER TABLE ${quoteIdent(table)} DROP FOREIGN KEY ${quoteIdent(fk.n)}`);
  }
  return targets;
}

async function currentDb(conn) {
  const [rows] = await conn.execute('SELECT DATABASE() AS db');
  return rows[0].db;
}

// ==================== v1 fixture ====================

const SNAPSHOT_TABLES = [
  'documents',
  'document_revisions',
  'document_chunks',
  'doc_ocr_results',
  'doc_ocr_images',
  'doc_document_tags',
  'doc_compare_runs',
  'doc_compare_items',
  'app_doc_bindings',
];

async function buildV1Fixture(conn) {
  // FK 落点所需的最小父表 stub（它们的 create 步骤不在本单⑤ 的靶子里，只需 id 可被引用）。
  const stubDdl = (table) => `CREATE TABLE ${quoteIdent(table)} (
    id VARCHAR(32) NOT NULL,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
  for (const stub of ['document_collections', 'attachments', 'doc_tags']) {
    await conn.execute(stubDdl(stub));
  }
  await conn.execute(`INSERT INTO document_collections (id) VALUES ('coll_v1')`);
  await conn.execute(`INSERT INTO attachments (id) VALUES ('att_v1')`);
  await conn.execute(`INSERT INTO doc_tags (id) VALUES ('tag_v1')`);

  await conn.execute(DDL_V1_DOCUMENTS);
  await conn.execute(DDL_V1_DOCUMENT_REVISIONS);
  await conn.execute(DDL_V1_DOC_OCR_RESULTS);
  await conn.execute(DDL_V1_DOC_OCR_IMAGES);
  await conn.execute(DDL_V1_DOCUMENT_CHUNKS);
  // 独立步骤 `documents current_revision_id fk to document_revisions`（:2291）的产物：
  // 真实 v1 库（升级链跑过⑤之前）是有这条的。
  await conn.execute(`ALTER TABLE documents ADD CONSTRAINT fk_document_current_revision FOREIGN KEY (id, current_revision_id) REFERENCES document_revisions(document_id, id) ON DELETE RESTRICT`);
  await conn.execute(DDL_V1_DOC_DOCUMENT_TAGS);
  await conn.execute(DDL_V1_DOC_COMPARE_RUNS);
  await conn.execute(DDL_V1_DOC_COMPARE_ITEMS);
  await conn.execute(DDL_V1_APP_DOC_BINDINGS);

  // 业务数据（迁移前后必须逐行等价）
  await conn.execute(
    `INSERT INTO documents (id, collection_id, doc_type, source_system, source_ref_id, title)
     VALUES ('doc_v1a','coll_v1','knowledge','drill-src','ref-a','v1 演练文档甲'),
            ('doc_v1b','coll_v1','contract','drill-src','ref-b','v1 演练文档乙')`,
  );
  await conn.execute(
    `INSERT INTO document_revisions (id, document_id, revision_no, created_by)
     VALUES ('rev_v1a','doc_v1a',1,'user_v1'),
            ('rev_v1b','doc_v1b',1,'user_v1')`,
  );
  await conn.execute(`UPDATE documents SET current_revision_id = 'rev_v1a' WHERE id = 'doc_v1a'`);
  await conn.execute(
    `INSERT INTO document_chunks (id, revision_id, chunk_type, title, content, seq)
     VALUES ('chk_v1a','rev_v1a','chunk','甲一','第一段分块正文',1),
            ('chk_v1b','rev_v1b','chunk','乙一','第二段分块正文',2)`,
  );
  await conn.execute(
    `INSERT INTO doc_ocr_results (id, document_id, revision_id, status)
     VALUES ('ocr_v1','doc_v1a','rev_v1a','completed')`,
  );
  await conn.execute(
    `INSERT INTO doc_ocr_images (id, ocr_result_id, attachment_id, media_type)
     VALUES ('img_v1','ocr_v1','att_v1','image/png')`,
  );
  await conn.execute(
    `INSERT INTO doc_document_tags (id, document_id, tag_id) VALUES ('dt_v1','doc_v1a','tag_v1')`,
  );
  await conn.execute(
    `INSERT INTO doc_compare_runs (id, document_id, base_version_id, target_version_id, status, created_by)
     VALUES ('cr_v1','doc_v1a','rev_v1a','rev_v1b','completed','user_v1')`,
  );
  await conn.execute(
    `INSERT INTO doc_compare_items (id, run_id, base_unit_id, target_unit_id, change_type)
     VALUES ('ci_v1','cr_v1','chk_v1a','chk_v1b','modified')`,
  );
  await conn.execute(
    `INSERT INTO app_doc_bindings (id, app_id, row_id, document_id, current_revision_id)
     VALUES ('bd_v1','app_v1','row_v1','doc_v1a','rev_v1a')`,
  );
}

/** 迁移前逐表快照：主键集合 + 行内容校验值。列形状固定在迁移前（`pinnedCols`）：
 * document_chunks 迁移后会多出 5 列，不钉列清单会让 JSON 多出键、把「一行不丢」误判成「变了」。
 * 新列的内容另走「老行新列必须 NULL」的专/assertSnapshotPreserved 只比钉住的列。 */
async function snapshotFixture(conn, database, pinnedCols = null) {
  const snapshot = {};
  for (const table of SNAPSHOT_TABLES) {
    const colNames = pinnedCols?.[table] ?? (await columnsOf(conn, database, table)).map((c) => c.name);
    const colList = colNames.map((c) => quoteIdent(c)).join(', ');
    const [rows] = await conn.query(`SELECT ${colList} FROM ${quoteIdent(table)}`);
    snapshot[table] = {
      cols: colNames,
      rows: new Map(rows.map((r) => [String(r.id), JSON.stringify(r)])),
    };
  }
  return snapshot;
}

function assertSnapshotPreserved(before, after, label) {
  for (const table of SNAPSHOT_TABLES) {
    const b = before[table];
    const a = after[table];
    assert.deepEqual(
      [...a.rows.keys()].sort(),
      [...b.rows.keys()].sort(),
      `${label}：${table} 主键集合变了（一行不丢/不增的要求被违反）`,
    );
    for (const [id, rowJson] of b.rows) {
      assert.equal(a.rows.get(id), rowJson, `${label}：${table} 行 ${id} 内容校验值变了`);
    }
  }
}

function colPinOf(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).map(([table, s]) => [table, s.cols]));
}

/**
 * ⑤ 的「确保存在」FK 目标（列对 + 引用列 + 删除规则；方案 B‴ 的规格表口径）。
 * T1 全量核，T2 只核被拆的 8 条。
 */
const REQUIRED_FKS = [
  { table: 'document_chunks', column: 'revision_id', refTable: 'document_revisions', refColumn: 'id', deleteRule: 'CASCADE' },
  { table: 'document_chunks', column: 'outline_id', refTable: 'document_outlines', refColumn: 'id', deleteRule: 'SET NULL' },
  { table: 'doc_compare_items', column: 'base_unit_id', refTable: 'document_chunks', refColumn: 'id', deleteRule: 'SET NULL' },
  { table: 'doc_compare_items', column: 'target_unit_id', refTable: 'document_chunks', refColumn: 'id', deleteRule: 'SET NULL' },
  { table: 'doc_compare_runs', column: 'document_id', refTable: 'documents', refColumn: 'id', deleteRule: 'CASCADE' },
  { table: 'doc_compare_runs', column: 'base_version_id', refTable: 'document_revisions', refColumn: 'id', deleteRule: 'CASCADE' },
  { table: 'doc_compare_runs', column: 'target_version_id', refTable: 'document_revisions', refColumn: 'id', deleteRule: 'CASCADE' },
  { table: 'doc_document_tags', column: 'document_id', refTable: 'documents', refColumn: 'id', deleteRule: 'CASCADE' },
  { table: 'app_doc_bindings', column: 'document_id', refTable: 'documents', refColumn: 'id', deleteRule: 'CASCADE' },
  { table: 'app_doc_bindings', column: 'current_revision_id', refTable: 'document_revisions', refColumn: 'id', deleteRule: 'SET NULL' },
];

/**
 * 半途态目标：旧 ⑤ 在 FOREIGN_KEY_CHECKS=0 下先拆后拆的 7 条 legacy FK + 只由 ⑤ 维护的
 * fk_binding_revision，共 8 条。按列对找实际约束名再拆（约束名跨库可能不同）。
 */
const T2_DROP_TARGETS = [
  ['doc_compare_items', 'base_unit_id'],
  ['doc_compare_items', 'target_unit_id'],
  ['doc_compare_runs', 'document_id'],
  ['doc_compare_runs', 'base_version_id'],
  ['doc_compare_runs', 'target_version_id'],
  ['doc_document_tags', 'document_id'],
  ['app_doc_bindings', 'document_id'],
  ['app_doc_bindings', 'current_revision_id'],
];

// ==================== T1：legacy v1 形状库迁移（判据 2 + V1 + V2 + V4） ====================

test('T1 v1 形状库：check false ⇒ migrate ⇒ 零破坏 + 数据逐行不丢 + 新形状齐备 + 写入路径回归 + 幂等', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    await buildV1Fixture(conn);

    const step = stepRebuildV2();

    // fixture 自身的 v1 事实（防 fixture 悄悄被改好）
    assert.equal(await tableExists(conn, FIXTURE_DB, 'document_outlines'), false, 'v1 fixture 不该有 document_outlines');
    assert.equal(await tableExists(conn, FIXTURE_DB, 'doc_process_runs'), false, 'v1 fixture 不该有 doc_process_runs');

    assert.equal(await step.check(conn), false, '⑤ 对 v1 形状库必须判 pending');

    const before = await snapshotFixture(conn, FIXTURE_DB);
    const beforeFks = await collectFks(conn, FIXTURE_DB);

    // —— 迁移（全程套 V2 零破坏守卫）——
    const sqlLog = [];
    await step.migrate(guardConnection(conn, sqlLog));
    assertNoDestructiveSql(sqlLog, 'T1 首次 migrate');
    assert.ok(
      sqlLog.some((sql) => /^\s*CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?`?document_outlines/i.test(sql)),
      '⑤ 必须补建 document_outlines（CREATE TABLE IF NOT EXISTS）',
    );
    assert.ok(
      sqlLog.some((sql) => /^\s*CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?`?doc_process_runs/i.test(sql)),
      '⑤ 必须补建 doc_process_runs（CREATE TABLE IF NOT EXISTS）',
    );

    assert.equal(await step.check(conn), true, '迁移后 check 必须 true');

    // —— 两张缺表回来了 ——
    assert.ok(await tableExists(conn, FIXTURE_DB, 'document_outlines'), 'document_outlines 必须被 ⑤ 补建');
    assert.ok(await tableExists(conn, FIXTURE_DB, 'doc_process_runs'), 'doc_process_runs 必须被 ⑤ 补建');

    // —— 数据一行不丢：逐表「主键集合 + 行内容校验值」（按迁移前的钉住列清单重查）——
    const after = await snapshotFixture(conn, FIXTURE_DB, colPinOf(before));
    assertSnapshotPreserved(before, after, 'T1');

    // —— document_chunks 新形状（列类型比较小写归一 + 去显示宽度，方案 §3 口径）——
    const cols = Object.fromEntries((await columnsOf(conn, FIXTURE_DB, 'document_chunks')).map((c) => [c.name, c]));
    // content TEXT → LONGTEXT（只扩宽）
    assert.ok(cols.content, 'content 列必须还在');
    assert.equal(cols.content.type, 'longtext', 'content 必须扩宽为 longtext');
    // chunk_type / metadata **保留不 DROP**（B2 裁决）；chunk_type 改可空（V1 判据的前提）
    assert.ok(cols.chunk_type, 'chunk_type 必须保留（B‴ 不 DROP 它）');
    assert.equal(cols.chunk_type.nullable, 'YES', "chunk_type 必须改成可空（NOT NULL 无默认值会打死 DocumentChunk.create）");
    assert.equal(cols.chunk_type.type, "enum('paragraph','chunk')", 'chunk_type 的取值域不许动');
    assert.ok(cols.metadata, 'metadata 必须保留不动');
    // 5 个新列：类型 + 可空性
    const NEW_COLUMNS = {
      outline_id: { type: 'varchar(32)', nullable: 'YES' },
      from_line: { type: 'int', nullable: 'YES' },
      to_line: { type: 'int', nullable: 'YES' },
      text_hash: { type: 'varchar(128)', nullable: 'YES' },
      byte_count: { type: 'int', nullable: 'YES' },
    };
    for (const [name, want] of Object.entries(NEW_COLUMNS)) {
      assert.ok(cols[name], `新列 ${name} 必须存在`);
      assert.equal(cols[name].type, want.type, `新列 ${name} 类型不符`);
      assert.equal(cols[name].nullable, want.nullable, `新列 ${name} 可空性不符`);
    }
    // 老行的新列是 NULL（补列不改写既有数据）
    const [oldRows] = await conn.execute(
      `SELECT id, outline_id, from_line, to_line, text_hash, byte_count FROM document_chunks WHERE id IN ('chk_v1a','chk_v1b')`,
    );
    assert.equal(oldRows.length, 2);
    for (const row of oldRows) {
      for (const name of Object.keys(NEW_COLUMNS)) {
        assert.equal(row[name], null, `既有行 ${row.id} 的新列 ${name} 应保持 NULL（补列不许改写数据）`);
      }
    }

    // —— 索引 ——
    const ukSeq = await indexDef(conn, FIXTURE_DB, 'document_chunks', 'uk_revision_seq');
    assert.ok(ukSeq, 'uk_revision_seq 必须在');
    assert.equal(ukSeq.unique, true, 'uk_revision_seq 必须唯一');
    assert.deepEqual(ukSeq.columns, ['revision_id', 'seq'], 'uk_revision_seq 列序必须是 (revision_id, seq)');
    for (const [name, columns] of [
      ['idx_chunk_revision', ['revision_id']],
      ['idx_chunk_emb_status', ['embedding_status']],
      ['idx_chunk_outline', ['outline_id']],
    ]) {
      const def = await indexDef(conn, FIXTURE_DB, 'document_chunks', name);
      assert.ok(def, `索引 ${name} 必须在`);
      assert.equal(def.unique, false, `索引 ${name} 应为非唯一`);
      assert.deepEqual(def.columns, columns, `索引 ${name} 的列不符`);
    }

    // —— FK（按列对 + 删除规则核，不按约束名）——
    // 评审可选 2：把测试自持的 REQUIRED_FKS 与实现的 DOC_REBUILD_FKS 钉死——桩测里
    // 「ADD CONSTRAINT 的 9 条 = DOC_REBUILD_FKS 减 fk_chunk_revision」那条断言是自指的（实现
    // 清单改了它跟着改），逐项比 {table,column,refTable,refColumn,deleteRule} 是这里唯一的外锚；
    // 真库侧再按**实现规格**（DOC_REBUILD_FKS，不是本地副本）核一遍。
    const pinFk = (fk) => `${fk.table}|${fk.column}|${fk.refTable}|${fk.refColumn}|${fk.deleteRule}`;
    assert.equal(DOC_REBUILD_FKS.length, 10,
      'DOC_REBUILD_FKS 应为 10 条（见实现注释：7 legacy + fk_binding_revision + chunks 自身 2）');
    assert.deepEqual(
      REQUIRED_FKS.map(pinFk),
      DOC_REBUILD_FKS.map(pinFk),
      'REQUIRED_FKS 与 DOC_REBUILD_FKS 必须逐项一致（{table,column,refTable,refColumn,deleteRule}）',
    );
    const afterFks = await collectFks(conn, FIXTURE_DB);
    for (const spec of DOC_REBUILD_FKS) {
      assertFkSatisfied(afterFks, spec, 'T1：');
    }
    // 既有 FK 没消失：迁移前每个 (表,列,引用列,规则) 迁移后仍在
    for (const fk of beforeFks) {
      const still = fksOnColumn(afterFks, fk.t, fk.c)
        .some((f) => f.rt === fk.rt && f.rc === fk.rc && f.rule === fk.rule);
      assert.ok(still, `T1：既有 FK ${fk.t}(${fk.c}) → ${fk.rt}(${fk.rc}) ${fk.rule} 迁移后必须还在`);
    }

    // —— V1 写入路径回归：lib/document-chunk-service.js:153-165 的字段形状（不带 chunk_type）——
    // 迁移前这形状在 v1 表上会撞 `Field 'chunk_type' doesn't have a default value`；
    // B‴ 修成 NULL DEFAULT NULL 后必须成功（chunk_type 修复的唯一证明，判据 5）。
    let writeErr = null;
    try {
      await conn.execute(
        `INSERT INTO document_chunks
           (id, revision_id, outline_id, title, content, seq, from_line, to_line, text_hash, byte_count, token_count, embedding_status)
         VALUES ('chk_v1write', 'rev_v1a', NULL, '写入路径回归', 'service 形状 INSERT', 901, 1, 2, 'hash-v1write', 12, 5, 'pending')`,
      );
    } catch (err) {
      writeErr = err;
    }
    assert.equal(writeErr, null, `DocumentChunk.create 字段形状 INSERT 必须成功（chunk_type 必须 NULL DEFAULT NULL），实际：${writeErr?.message}`);
    assert.equal(
      await scalar(conn, `SELECT COUNT(*) FROM document_chunks WHERE id = 'chk_v1write'`),
      1,
    );

    // —— V4 幂等：再跑一次 ⇒ check 仍 true 且不再发任何 DDL ——
    // 基线：把 V1 回归行一并纳入（它是在 T1 主快照之后才插的）。
    const beforeIdempotent = await snapshotFixture(conn, FIXTURE_DB);
    const sqlLog2 = [];
    await step.migrate(guardConnection(conn, sqlLog2));
    assertNoDestructiveSql(sqlLog2, 'T1 幂等重跑');
    assert.equal(await step.check(conn), true, '幂等重跑后 check 仍必须 true');
    const secondPassDdl = sqlLog2.filter(isDdlSql).map((s) => s.replace(/\s+/g, ' ').slice(0, 160));
    assert.deepEqual(secondPassDdl, [], `第二次 migrate 必须零 DDL（缺什么才补什么），实际：${secondPassDdl.join(' | ')}`);

    // 幂等重跑不许动数据（写入路径的回归行也还在）
    const afterIdempotent = await snapshotFixture(conn, FIXTURE_DB, colPinOf(beforeIdempotent));
    assertSnapshotPreserved(beforeIdempotent, afterIdempotent, 'T1 幂等重跑后');
    assert.ok(await tableExists(conn, FIXTURE_DB, 'document_chunks'));
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});

// ==================== T2：半途态 fixture（判据 3 / V3） ====================

test('T2 半途态（8 条 FK 被拆）：check false ⇒ migrate 把 8 条 FK 全补回来且 check true', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    await buildV1Fixture(conn);

    const step = stepRebuildV2();
    const sqlLog0 = [];
    await step.migrate(guardConnection(conn, sqlLog0));
    assertNoDestructiveSql(sqlLog0, 'T2 前置收敛');
    assert.equal(await step.check(conn), true, '前置：v1 库必须先收敛到 v2');

    // 模拟旧 ⑤ 崩在「拆 FK 之后」：8 条目标 FK 全拆（按列对找实际约束名，不硬编码名字）
    for (const [table, column] of T2_DROP_TARGETS) {
      await dropFkByColumnPair(conn, table, column, 'T2');
    }
    const missing = await collectFks(conn, FIXTURE_DB);
    for (const [table, column] of T2_DROP_TARGETS) {
      assert.deepEqual(fksOnColumn(missing, table, column), [], `前置：${table}(${column}) 的 FK 必须已拆干净`);
    }

    // 数据没被拆 FK 弄丢（拆 FK 只动约束）
    const before = await snapshotFixture(conn, FIXTURE_DB);

    assert.equal(
      await step.check(conn),
      false,
      '8 条目标 FK 缺失（数据可满足）⇒ ⑤ 必须判 pending——这正是旧 check 看不见、B‴ check 必须看见的半途态',
    );

    const sqlLog = [];
    await step.migrate(guardConnection(conn, sqlLog));
    assertNoDestructiveSql(sqlLog, 'T2 修复 migrate');
    assert.equal(await step.check(conn), true, '修复后 check 必须 true');

    const after = await collectFks(conn, FIXTURE_DB);
    for (const spec of REQUIRED_FKS.filter(
      (s) => T2_DROP_TARGETS.some(([t, c]) => t === s.table && c === s.column),
    )) {
      assertFkSatisfied(after, spec, 'T2：');
    }
    assertSnapshotPreserved(before, await snapshotFixture(conn, FIXTURE_DB, colPinOf(before)), 'T2');
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});

// ==================== T3：全新安装（判据 1） ====================

function parseSummaryFailedCount(output) {
  // 摘要行是 `❌ Failed:  N`（upgrade-database.js 的汇总）；逐步失败行是 `Failed: <步骤名> - <错误>`，
  // 不匹配「纯数字」。取最后一次出现的数字摘要。
  const hits = [...String(output).matchAll(/Failed:\s+(\d+)\s*$/gm)];
  return hits.length > 0 ? Number(hits[hits.length - 1][1]) : null;
}

function runScript(scriptPath, args, env, timeoutMs) {
  try {
    return { ok: true, stdout: execFileSync('node', [scriptPath, ...args], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'inherit'],
    }) };
  } catch (err) {
    return { ok: false, stdout: String(err.stdout ?? ''), message: err.message };
  }
}

test('T3 全新安装：init Failed 0 ⇒ dry-run Pending 0 / Failed 0、⑤ 只出现在 skipped、fk_binding_revision 在', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FRESH_DB);
    const env = {
      ...process.env,
      DB_HOST,
      DB_PORT: String(DB_PORT),
      DB_USER,
      DB_PASSWORD: process.env.DB_PASSWORD,
      DB_NAME: FRESH_DB,
    };

    // 退出码不可靠（init-database.js 收尾的 upgrade 失败也不非 0），判据看输出里的 Failed 计数。
    const initRun = runScript(INIT_SCRIPT, [], env, 600_000);
    assert.ok(initRun.ok, `init-database 子进程异常退出：${initRun.message}`);
    assert.equal(
      parseSummaryFailedCount(initRun.stdout),
      0,
      `init 收尾的 upgrade 必须 Failed 0（判据 1）；摘要片段：${(initRun.stdout.match(/📊 Upgrade Summary[\s\S]{0,400}/) ?? ['<没打到摘要>'])[0]}`,
    );
    // 解耦（方案 §1）：新装库不再依赖 ⑤——init 内⑤ 就应该是 Skipped，不该被 Applied。
    assert.match(
      initRun.stdout,
      /Skipped: doc platform core tables rebuild v2\b/,
      '判据 1：全新安装已解耦（create 步骤原生 v2 形状），init 收尾的 upgrade 里 ⑤ 必须以 Skipped 出现',
    );
    assert.doesNotMatch(
      initRun.stdout,
      /Applied: doc platform core tables rebuild v2\b/,
      '判据 1：全新安装不该再靠 ⑤ 的 DROP+CREATE 兜底（init 阶段 ⑤ 不许被 Applied）',
    );
    assert.doesNotMatch(
      initRun.stdout,
      /Failed: doc platform core tables rebuild v2\b/,
      '⑤ 在 init 阶段不许失败',
    );

    const dryRun = runScript(UPGRADE_SCRIPT, ['--dry-run'], env, 300_000);
    assert.ok(dryRun.ok, `upgrade --dry-run 子进程异常退出：${dryRun.message}`);
    assert.match(dryRun.stdout, /Pending \(would apply; not applied\): 0/, 'dry-run 必须 Pending 0');
    assert.equal(parseSummaryFailedCount(dryRun.stdout), 0, 'dry-run 必须 Failed 0');
    assert.match(
      dryRun.stdout,
      /Skipped: doc platform core tables rebuild v2\b/,
      '⑤ 在已收敛的新装库上必须出现在 skipped',
    );
    assert.doesNotMatch(
      dryRun.stdout,
      /Pending \(dry-run; not applied\): doc platform core tables rebuild v2\b/,
      '⑤ 不许出现在 pending',
    );

    // 全新安装库上 fk_binding_revision 必须在（B1：过去它只由 ⑤ 建，新装库若不跑 ⑤ 就永远缺）
    conn = await openDrillDb(FRESH_DB);
    const fks = await collectFks(conn, FRESH_DB);
    assertFkSatisfied(
      fks,
      { table: 'app_doc_bindings', column: 'current_revision_id', refTable: 'document_revisions', refColumn: 'id', deleteRule: 'SET NULL' },
      'T3：',
    );
    // 顺带钉住新装库 document_chunks 的 v2 形状（create 步骤 DDL 改 v2 的回归位）
    const cols = Object.fromEntries((await columnsOf(conn, FRESH_DB, 'document_chunks')).map((c) => [c.name, c]));
    assert.ok(cols.outline_id && cols.from_line && cols.to_line && cols.text_hash && cols.byte_count,
      '新装库 document_chunks 必须原生带 5 个 v2 列');
    assert.equal(cols.content.type, 'longtext', '新装库 document_chunks.content 必须原生 LONGTEXT');
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FRESH_DB);
    await root.end().catch(() => {});
  }
});

// ==================== T4：孤儿 / 错对象（判据 4） ====================

test('T4a 孤儿 outline_id：FK 缺失 + 数据不可满足 ⇒ check 判已做过（不永久 pending）、migrate 不抛、不删数据', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    await buildV1Fixture(conn);
    const step = stepRebuildV2();
    await step.migrate(conn);
    assert.equal(await step.check(conn), true);

    // 评审可选 1（起点）：收敛态的 notice 出口必须干净（全仓 collectFkTargetNotices 零测试，
    // 从这里开始咬：先钉「无事时不报」，再钉「有事时必报」）。
    assert.deepEqual(
      await collectFkTargetNotices(conn),
      [],
      '收敛态演练库不得报出任何「孤立行挡住 FK」notice（起点守卫，防下面的断言空转）',
    );

    // 拆掉 fk_chunk_outline，再造一条孤儿 outline_id（FK 检查只在测试连接会话内短暂关，
    // 不进 ⑤ 的 SQL——零破坏守卫管的是⑤ 自己不许开 FKC=0）。
    await dropFkByColumnPair(conn, 'document_chunks', 'outline_id', 'T4a');
    await conn.execute('SET FOREIGN_KEY_CHECKS = 0');
    try {
      await conn.execute(
        `INSERT INTO document_chunks (id, revision_id, outline_id, content, seq)
         VALUES ('chk_orphan', 'rev_v1a', 'out_ghost', '孤儿 outline_id 指向不存在的章节', 902)`,
      );
    } finally {
      await conn.execute('SET FOREIGN_KEY_CHECKS = 1');
    }

    // 仓库约定：数据不可满足 ⇒ 判已做过 + notice + 不阻塞（A2 同款语义），绝不能永久 pending。
    assert.equal(
      await step.check(conn),
      true,
      '孤儿行挡住 fk_chunk_outline 时 ⑤ 必须判已做过（不可满足≠待做），不得造永久 pending',
    );

    // 「数据不可满足 ⇒ 判已做过 + 不阻塞」的另一半承诺：这条阻塞必须在 collectFkTargetNotices
    // 出口里可见（#1332 可见性约定；评审可选 1，该函数此前全仓零测试）。
    const notices = await collectFkTargetNotices(conn);
    const outlineNotice = notices.find((n) => n.table === 'document_chunks' && n.column === 'outline_id'
      && n.refTable === 'document_outlines' && n.refColumn === 'id');
    assert.ok(outlineNotice,
      `collectFkTargetNotices 必须报出 fk_chunk_outline 的孤立行条目，实际：${JSON.stringify(notices)}`);
    assert.equal(outlineNotice.orphans, 1, '孤立行数应为 1（那条 chk_orphan）');
    assert.equal(
      formatFkTargetNotices(notices),
      'document_chunks.outline_id → document_outlines.id (orphans: 1)',
      'notice 的格式化出口必须逐字报出该行（起点已钉收敛态为空，此处有且仅应有这一条）',
    );
    assert.ok(!notices.some((n) => n.table === 'document_chunks' && n.column === 'revision_id'),
      '已就位的 FK（fk_chunk_revision）不得混进 notice');

    await step.migrate(conn); // 必须不抛
    assert.equal(await step.check(conn), true, '重跑后仍判已做过，不来回抖动');
    assert.equal(
      formatFkTargetNotices(await collectFkTargetNotices(conn)),
      'document_chunks.outline_id → document_outlines.id (orphans: 1)',
      'migrate 不得把 notice 修没（既不建 FK 也不删孤儿 ⇒ 可见性必须维持）',
    );

    // 判据 4/S7：不自动删孤儿行、不静默清数据；documents 也必须一行没少
    assert.equal(
      await scalar(conn, `SELECT COUNT(*) FROM document_chunks WHERE id = 'chk_orphan' AND outline_id = 'out_ghost'`),
      1,
      '孤儿行必须原样保留（⑤ 只报 notice，不自动删数据）',
    );
    assert.equal(await scalar(conn, 'SELECT COUNT(*) FROM documents'), 2, 'documents 不许被清空');
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});

test('T4b 同列错规则 FK（SET NULL 被错建成 CASCADE）：check false ⇒ migrate 按列 DROP 再按规则 ADD', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    await buildV1Fixture(conn);
    const step = stepRebuildV2();
    await step.migrate(conn);
    assert.equal(await step.check(conn), true);

    // 把 app_doc_bindings(current_revision_id → document_revisions.id) 的删除规则换成 CASCADE
    //（目标是 SET NULL；列可空，错规则能合法建出来——取证边界注）。
    await dropFkByColumnPair(conn, 'app_doc_bindings', 'current_revision_id', 'T4b');
    await conn.execute(
      `ALTER TABLE app_doc_bindings ADD CONSTRAINT fk_binding_revision_wrongrule
       FOREIGN KEY (current_revision_id) REFERENCES document_revisions(id) ON DELETE CASCADE`,
    );

    assert.equal(
      await step.check(conn),
      false,
      '同列错规则 FK（CASCADE ≠ 目标 SET NULL）必须判 pending——fkRelationshipPresent 升级后规则要核进公共判定',
    );

    // 这一步 migrate **合法地**要发 DROP FOREIGN KEY（按列拆错规则 FK 再按规则 ADD），
    // 所以此处只记日志、不套零破坏守卫（守卫是 T1/T2「无中生有也拆」的守卫）。
    const sqlLog = [];
    await step.migrate(guardConnection(conn, sqlLog));
    assert.equal(await step.check(conn), true, '修复后 check 必须 true');

    // 评审可选 5：T4b 的破坏性 SQL 恰好等于 1 条 DROP FOREIGN KEY（就是拆那条错规则 FK），
    // 不得顺手发 DROP TABLE / FOREIGN_KEY_CHECKS=0（复用 T1/T2 零破坏守卫的同一份模式，
    // 口径从「0 条」换成「白名单计数」）。
    const destructiveCounts = DESTRUCTIVE_PATTERNS
      .map(({ label, re }) => `${label}:${sqlLog.filter((sql) => re.test(sql)).length}`)
      .join(' ');
    assert.equal(destructiveCounts, 'DROP TABLE:0 DROP FOREIGN KEY:1 SET FOREIGN_KEY_CHECKS = 0:0',
      `T4b 破坏性 SQL 白名单被破坏：${destructiveCounts}`);
    assert.match(
      sqlLog.find((sql) => /DROP\s+FOREIGN\s+KEY/i.test(sql)),
      /DROP\s+FOREIGN\s+KEY\s+`fk_binding_revision_wrongrule`/i,
      '唯一那条 DROP FOREIGN KEY 必须是拆 fk_binding_revision_wrongrule 的',
    );

    const after = await collectFks(conn, FIXTURE_DB);
    assertFkSatisfied(
      after,
      { table: 'app_doc_bindings', column: 'current_revision_id', refTable: 'document_revisions', refColumn: 'id', deleteRule: 'SET NULL' },
      'T4b：',
    );
    const wrongRuleLeft = fksOnColumn(after, 'app_doc_bindings', 'current_revision_id')
      .filter((f) => f.rt === 'document_revisions' && f.rule === 'CASCADE');
    assert.deepEqual(wrongRuleLeft, [], '错规则的 CASCADE 版本必须被拆掉，不能与 SET NULL 版本共存');
    assert.equal(
      await scalar(conn, `SELECT COUNT(*) FROM app_doc_bindings WHERE id = 'bd_v1' AND current_revision_id = 'rev_v1a'`),
      1,
      '修 FK 不许动数据行',
    );
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});

// ==================== T4c：同名错定义索引（评审可选 3） ====================

test('T4c 同名错定义索引（uk_revision_seq 非唯一冒充唯一）：check false ⇒ migrate 按名 DROP 再按规格重建（唯一 + 列序 (revision_id, seq)）', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    await buildV1Fixture(conn);
    const step = stepRebuildV2();
    await step.migrate(conn);
    assert.equal(await step.check(conn), true, '前置：v1 库必须先收敛到 v2');

    // 造「同名错定义」：uk_revision_seq 被换成同列序的**非唯一**索引（名字在、列在，
    // 唯一性没了——只按名字查的旧判定会漏；v1 库里它是 UNIQUE KEY，拆了重建同名非唯一合法）。
    await conn.execute('ALTER TABLE document_chunks DROP INDEX uk_revision_seq');
    await conn.execute('CREATE INDEX uk_revision_seq ON document_chunks (revision_id, seq)');
    const wrong = await indexDef(conn, FIXTURE_DB, 'document_chunks', 'uk_revision_seq');
    assert.ok(wrong && wrong.unique === false, '前置：同名非唯一的 uk_revision_seq 已造成');

    assert.equal(
      await step.check(conn),
      false,
      '同名错定义索引（非唯一冒充唯一）必须判 pending（hasIndexDefinition 核唯一性+列序）',
    );

    // 这一步**合法地**发 DROP INDEX + ADD UNIQUE INDEX（零破坏守卫禁的是 DROP TABLE /
    // DROP FOREIGN KEY / FKC=0，不在此路径上）。
    const sqlLog = [];
    await step.migrate(guardConnection(conn, sqlLog));
    assertNoDestructiveSql(sqlLog, 'T4c 索引重建 migrate');
    const dropIdx = sqlLog.filter((sql) => /DROP\s+INDEX/i.test(sql));
    assert.equal(dropIdx.length, 1, `必须按名恰好 DROP 一次：${dropIdx.join(' | ')}`);
    assert.match(dropIdx[0], /DROP INDEX `uk_revision_seq`/i, 'DROP 的必须是同名的那条错定义');
    assert.ok(
      sqlLog.some((sql) => /ADD UNIQUE INDEX `uk_revision_seq` \(`revision_id`, `seq`\)/i.test(sql)),
      `必须按规格定义重建（UNIQUE + 列序 (revision_id, seq)），实际：${sqlLog.filter((s) => /ADD\s+(UNIQUE\s+)?INDEX/i.test(s)).join(' | ')}`,
    );

    assert.equal(await step.check(conn), true, '重建后 check 必须 true');
    const fixed = await indexDef(conn, FIXTURE_DB, 'document_chunks', 'uk_revision_seq');
    assert.equal(fixed.unique, true, 'uk_revision_seq 必须被重建为唯一');
    assert.deepEqual(fixed.columns, ['revision_id', 'seq'], 'uk_revision_seq 列序必须是 (revision_id, seq)');

    // 索引拆重建不许动数据；收敛后再跑一次必须零 DDL（幂等，防拆了建、建了又拆）。
    assert.equal(await scalar(conn, 'SELECT COUNT(*) FROM document_chunks'), 2, '索引拆重建不许动数据行');
    const sqlLog2 = [];
    await step.migrate(guardConnection(conn, sqlLog2));
    assert.deepEqual(
      sqlLog2.filter(isDdlSql).map((s) => s.replace(/\s+/g, ' ').slice(0, 160)),
      [],
      `修复后第二次 migrate 必须零 DDL，实际：${sqlLog2.filter(isDdlSql).join(' | ')}`,
    );
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});

// ==================== M1（必修）：NO ACTION ≡ RESTRICT 归一的连库回归 ====================
// 评审实测：init-database.js 的 `fk_position_department` 建表原文是 `ON DELETE RESTRICT`，而
// `TARGET_FKS_1326` 规格写 `deleteRule: 'NO ACTION'`。fkRelationshipPresent 把 DELETE_RULE
// 核进公共判定后，这条在全新安装库上把 `widen id columns to varchar(32) (#1326)` 判成永久
// pending（修前实测 verify1332e：Pending 含 widen）。修法：判定里把 NO ACTION 与 RESTRICT
// 归一（InnoDB 语义相同）。本用例就是防这条再漏的断言。
// 库口径注：fkRelationshipPresent 与 widen 步骤内部按 DB_CONFIG.database（= 进程 env DB_NAME）
// 过滤 INFORMATION_SCHEMA，本文件既有 T1–T4 已同此约束：连库门禁须用 DB_NAME=touwaka_verify1332v
// 跑（与 FIXTURE_DB 同名），否则核的是别的 schema，本文件所有连库用例一起失真。

/** init-database.js #29/#30 建表原文（逐字，含 FK 的 ON DELETE RESTRICT——全新安装库的真实形状）。 */
const DDL_INIT_DEPARTMENTS = `
  CREATE TABLE IF NOT EXISTS departments (
    id VARCHAR(32) PRIMARY KEY,
    name VARCHAR(100) NOT NULL COMMENT '部门名称',
    parent_id VARCHAR(32) NULL COMMENT '父部门ID',
    path VARCHAR(255) NULL COMMENT '层级路径，如 /1/2/3',
    level INT DEFAULT 1 COMMENT '层级深度(1-4)',
    sort_order INT DEFAULT 0 COMMENT '同级排序',
    description TEXT NULL COMMENT '部门描述',
    status ENUM('active', 'inactive') DEFAULT 'active',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_parent (parent_id),
    INDEX idx_path (path),
    INDEX idx_status (status),
    UNIQUE INDEX uk_path (path)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='部门表'
`;

const DDL_INIT_POSITIONS = `
  CREATE TABLE IF NOT EXISTS positions (
    id VARCHAR(32) PRIMARY KEY,
    name VARCHAR(100) NOT NULL COMMENT '职位名称',
    department_id VARCHAR(32) NOT NULL COMMENT '所属部门',
    is_manager BIT(1) DEFAULT b'0' COMMENT '是否为负责人职位',
    sort_order INT DEFAULT 0 COMMENT '排序',
    description TEXT NULL COMMENT '职位描述',
    status ENUM('active', 'inactive') DEFAULT 'active',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_department (department_id),
    INDEX idx_status (status),
    CONSTRAINT fk_position_department FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE RESTRICT
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='职位表'
`;

test('M1 回归 NO ACTION≡RESTRICT：init 形状 fk_position_department（RESTRICT）对规格 NO ACTION 判 satisfied，widen #1326 在 init 形状库上 check true', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    // init 形状库（该 FK 口径的等价 fixture）：只建 departments + positions 两表——
    // TARGET_FKS_1326 的其余目标在这个 schema 里前提缺失（表不在 ⇒ 判已做过），不会掺进来。
    await conn.execute(DDL_INIT_DEPARTMENTS);
    await conn.execute(DDL_INIT_POSITIONS);

    // fixture 事实前置（防 fixture 悄悄变好让断言空转）：库里这条 FK 的 DELETE_RULE 真是 RESTRICT。
    const fact = fksOnColumn(await collectFks(conn, FIXTURE_DB), 'positions', 'department_id')
      .find((f) => f.rt === 'departments' && f.rc === 'id');
    assert.ok(fact, '前置：fk_position_department 必须已建出');
    assert.equal(fact.rule, 'RESTRICT', '前置：init 建表原文必须真报 RESTRICT（否则本用例验的不是 M1）');

    const fkSpec = {
      name: 'fk_position_department', table: 'positions', column: 'department_id',
      refTable: 'departments', refColumn: 'id', deleteRule: 'NO ACTION', updateRule: 'NO ACTION',
    };
    // 归一判定：NO ACTION 规格对 RESTRICT 形状必须判 satisfied（修前这里是 false ⇒ widen 永久 pending）；
    // RESTRICT 规格同理；其它规则的错配仍须判 pending。
    assert.equal(await fkRelationshipPresent(conn, fkSpec), true,
      'M1：规格 NO ACTION 对库内 RESTRICT 形状必须判 satisfied（InnoDB 里两者等价）');
    assert.equal(await fkRelationshipPresent(conn, { ...fkSpec, deleteRule: 'RESTRICT' }), true,
      'M1：规格 RESTRICT 对 RESTRICT 形状当然判 satisfied');
    assert.equal(await fkRelationshipPresent(conn, { ...fkSpec, deleteRule: 'CASCADE' }), false,
      '归一只并 NO ACTION/RESTRICT：CASCADE 错配仍须判 pending');
    assert.equal(await fkRelationshipPresent(conn, { ...fkSpec, deleteRule: 'SET NULL' }), false,
      'SET NULL 错配仍须判 pending');

    // 真机口径（工单 M1）：init 形状库上 widen #1326 步骤 check 必须 true。
    const stepWiden = MIGRATIONS.find((m) => m.name === 'widen id columns to varchar(32) (#1326)');
    assert.ok(stepWiden, '缺少迁移步骤：widen id columns to varchar(32) (#1326)');
    assert.equal(await stepWiden.check(conn), true,
      'M1：全新安装（RESTRICT）形状库上 widen #1326 不得判 pending（修前 verify1332e 实测 pending）');

    // 极性守卫：把这条 FK 整个拆掉 ⇒ check 必须转 false——证明上一条 true 不是「FK 不在也 true」的空转。
    await dropFkByColumnPair(conn, 'positions', 'department_id', 'M1 极性');
    assert.equal(await stepWiden.check(conn), false, 'FK 缺失（数据可满足）时 widen 仍必须判 pending');
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});

// ==================== D1–D4（#1332 five-d：copilot 对已合并 PR #1337 的 2 条必修）====================
// 必修 1：⑤ migrate 对 5 个新增列只按**列名**（hasColumn）判断 ⇒ 「列在但形状不符」（如 NOT NULL / BIGINT）
//         时永不收敛、每次启动都失败；content 列缺失时又直接 MODIFY ⇒ Unknown column 'content'。
// 判据 10：只许扩宽（可空性放宽），**类型收窄必须显式失败**，不许静默改窄/静默跳过。
// 必修 2：chunk_type 的 MODIFY 硬编码 ENUM('paragraph','chunk') + 硬编码注释 ⇒ 宽 ENUM 库被收窄取值域
//         （严格模式 Data truncated / 非严格静默截断）、注释被覆盖；修法是先读当前 COLUMN_TYPE/
//         COLUMN_COMMENT 再原样拼 MODIFY，只放宽可空。D3 即 touwaka_verify1332g 的同类状态。

/** 收敛基座：v1 fixture 先被 ⑤ 收敛一次，再注入**本用例唯一**的坏形状 ⇒ check false 恰有一个成因，
 * 红红在对的位置、绿绿的恰是这一处修法（D1–D4 共用）。 */
async function buildConvergedFixture(conn) {
  await buildV1Fixture(conn);
  const step = stepRebuildV2();
  await step.migrate(conn);
  assert.equal(await step.check(conn), true, '前置：v1 fixture 必须先收敛到 v2');
  return step;
}

test('D1 from_line 存在但 NOT NULL（类型一致）：check false ⇒ migrate 放宽为 NULL ⇒ check true 且数据不改（five-d 必修 1 前半）', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    const step = await buildConvergedFixture(conn);

    // 注入：列在、类型仍 int、只有可空性不符（工单复现的「每次启动都失败」态）。
    await conn.execute(`UPDATE document_chunks SET from_line = 7 WHERE id = 'chk_v1a'`);
    await conn.execute(`UPDATE document_chunks SET from_line = 12 WHERE id = 'chk_v1b'`);
    await conn.execute('ALTER TABLE document_chunks MODIFY COLUMN from_line INT NOT NULL');
    const broken = await columnMeta(conn, FIXTURE_DB, 'document_chunks', 'from_line');
    assert.equal(broken.IS_NULLABLE, 'NO', '前置：from_line 已改成 NOT NULL');
    assert.equal(normalizeColumnType(broken.COLUMN_TYPE), 'int', '前置：类型仍 int（只差可空性）');

    assert.equal(await step.check(conn), false, '类型一致但 NOT NULL ⇒ check（hasColumnDefinition 核可空性）必须判 pending');

    const sqlLog = [];
    await step.migrate(guardConnection(conn, sqlLog));
    assertNoDestructiveSql(sqlLog, 'D1 放宽 migrate');
    assert.ok(
      sqlLog.some((sql) => /ALTER TABLE document_chunks MODIFY COLUMN from_line INT NULL/i.test(sql)),
      `必须发 MODIFY（复用 col.add 完整列定义，扩宽方向），实际：${sqlLog.filter((s) => /document_chunks/.test(s) && !/^SELECT/i.test(s)).join(' | ')}`,
    );
    assert.equal(await step.check(conn), true, '放宽后 check 必须 true（旧实现按名 hasColumn 跳过 ⇒ 永远 false）');

    const fixed = await columnMeta(conn, FIXTURE_DB, 'document_chunks', 'from_line');
    assert.equal(fixed.IS_NULLABLE, 'YES', 'from_line 必须放宽为可空');
    assert.equal(normalizeColumnType(fixed.COLUMN_TYPE), 'int', '只放宽可空，类型仍是 int');

    // 数据不改：MODIFY 不许改写既有值
    const [rows] = await conn.execute(
      `SELECT id, from_line FROM document_chunks WHERE id IN ('chk_v1a','chk_v1b') ORDER BY id`,
    );
    assert.deepEqual(rows.map((r) => [r.id, Number(r.from_line)]), [['chk_v1a', 7], ['chk_v1b', 12]],
      '放宽可空不许改写既有数据');

    // 「定义达标才 continue」不许破收敛态零 DDL（T1 同口径）
    const sqlLog2 = [];
    await step.migrate(guardConnection(conn, sqlLog2));
    assert.deepEqual(
      sqlLog2.filter(isDdlSql).map((s) => s.replace(/\s+/g, ' ').slice(0, 160)),
      [],
      `D1 修复后第二次 migrate 必须零 DDL，实际：${sqlLog2.filter(isDdlSql).join(' | ')}`,
    );
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});

test('D2 from_line 是 BIGINT（类型不一致）：check false ⇒ migrate 抛显式错误（消息含列名/现有类型/规格类型/收窄语义）且列类型不动（five-d 必修 1 · 判据 10）', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    const step = await buildConvergedFixture(conn);

    await conn.execute('ALTER TABLE document_chunks MODIFY COLUMN from_line BIGINT NULL');
    assert.equal((await columnMeta(conn, FIXTURE_DB, 'document_chunks', 'from_line')).COLUMN_TYPE, 'bigint(20)',
      '前置：MariaDB 11.7 对 BIGINT 列报 bigint(20)（与规格 int 类型不一致）');
    assert.equal(await step.check(conn), false, '类型 bigint vs 规格 int ⇒ check 必须判 pending');

    const sqlLog = [];
    let migrateErr = null;
    try {
      await step.migrate(guardConnection(conn, sqlLog));
    } catch (err) {
      migrateErr = err;
    }
    assert.ok(migrateErr, 'bigint→int 是收窄方向：必须抛显式错误（旧实现静默跳过 ⇒ 永久 pending，正是本单复现的故障）');
    assert.match(migrateErr.message, /document_chunks\.from_line/, '错误消息必须点明 document_chunks.<列名>');
    assert.match(migrateErr.message, /bigint/, '错误消息必须点明现有类型');
    assert.match(migrateErr.message, /\bint\b/, '错误消息必须点明规格类型');
    assert.match(migrateErr.message, /收窄/, '错误消息必须点明收窄不允许自动改');
    assert.ok(
      !sqlLog.some((sql) => /MODIFY COLUMN from_line/i.test(sql)),
      '不得偷发 MODIFY 改窄列（收窄只报错不改列）',
    );

    assert.equal((await columnMeta(conn, FIXTURE_DB, 'document_chunks', 'from_line')).COLUMN_TYPE, 'bigint(20)',
      '列类型必须仍是 bigint(20)（显式失败 ≠ 偷改成 int）');
    assert.equal(await step.check(conn), false, '显式失败后状态不变，check 仍 pending（不许假装完成）');
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});

test('D3 chunk_type 宽 ENUM NOT NULL 且有 custom 行：check false ⇒ migrate 放宽可空后 COLUMN_TYPE/注释/行数据全保留（five-d 必修 2）', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    const step = await buildConvergedFixture(conn);

    // 注入：取值域更宽（多 custom）+ NOT NULL + 注释被换成「自定义类型」——touwaka_verify1332g 的同类形状。
    await conn.execute("ALTER TABLE document_chunks MODIFY COLUMN chunk_type ENUM('paragraph','chunk','custom') NOT NULL COMMENT '自定义类型'");
    await conn.execute(
      `INSERT INTO document_chunks (id, revision_id, chunk_type, content, seq)
       VALUES ('chk_wide','rev_v1a','custom','宽枚举 custom 行', 903)`,
    );
    const broken = await columnMeta(conn, FIXTURE_DB, 'document_chunks', 'chunk_type');
    assert.equal(broken.COLUMN_TYPE, "enum('paragraph','chunk','custom')", '前置：宽 ENUM 已注入');
    assert.equal(broken.IS_NULLABLE, 'NO', '前置：NOT NULL 已注入');
    assert.equal(broken.COLUMN_COMMENT, '自定义类型', '前置：库内注释已换（规格不核注释，check 只因可空性 false）');

    assert.equal(await step.check(conn), false, 'chunk_type NOT NULL ⇒ check（DOC_REBUILD_CHUNK_TYPE_RELAX 只核可空）必须判 pending');

    const sqlLog = [];
    await step.migrate(guardConnection(conn, sqlLog)); // 旧实现在此抛 Data truncated（硬编码 ENUM 收窄掉 custom）
    assertNoDestructiveSql(sqlLog, 'D3 放宽 migrate');
    assert.ok(
      sqlLog.some((sql) => /MODIFY COLUMN chunk_type enum\('paragraph','chunk','custom'\) NULL DEFAULT NULL/i.test(sql)),
      `MODIFY 必须原样复用当前 COLUMN_TYPE（不许硬编码 ENUM('paragraph','chunk')），实际：${sqlLog.filter((s) => /chunk_type/.test(s)).join(' | ')}`,
    );
    assert.equal(await step.check(conn), true, '放宽可空后 check 必须 true');

    const relaxed = await columnMeta(conn, FIXTURE_DB, 'document_chunks', 'chunk_type');
    assert.equal(relaxed.IS_NULLABLE, 'YES', '可空已放宽');
    assert.equal(relaxed.COLUMN_TYPE, "enum('paragraph','chunk','custom')", 'ENUM 取值域必须原样保留（custom 没被抹掉）');
    assert.equal(relaxed.COLUMN_COMMENT, '自定义类型', '列注释必须保留（不许被硬编码注释覆盖）');

    const [rows] = await conn.execute(`SELECT id, chunk_type FROM document_chunks WHERE id = 'chk_wide'`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].chunk_type, 'custom', '既有 custom 行不许被截断/改写');
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});

test('D4 content 列缺失：check false ⇒ migrate 走 ADD COLUMN … LONGTEXT NULL（不是 MODIFY）⇒ check true（five-d 必修 1 后半）', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    const step = await buildConvergedFixture(conn);

    await conn.execute('ALTER TABLE document_chunks DROP COLUMN content');
    assert.equal(
      await scalar(conn, 'SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?', [FIXTURE_DB, 'document_chunks', 'content']),
      0, '前置：content 列已删（工单里的「另一半」：列不存在时旧实现直接 MODIFY ⇒ Unknown column）',
    );
    assert.equal(await step.check(conn), false, 'content 缺失 ⇒ check（hasColumnDefinition 列不在即 false）必须判 pending');

    const sqlLog = [];
    await step.migrate(guardConnection(conn, sqlLog)); // 旧实现在此抛 Unknown column 'content'
    assertNoDestructiveSql(sqlLog, 'D4 补列 migrate');
    const contentDdl = sqlLog.filter((s) => /ADD COLUMN content|MODIFY COLUMN content/i.test(s));
    assert.equal(contentDdl.length, 1, `content 补齐必须恰好一条 DDL：${contentDdl.join(' | ')}`);
    assert.match(contentDdl[0], /ADD COLUMN content LONGTEXT NULL/i, '列缺失必须走 ADD（对不存在的列 MODIFY 即 Unknown column）');
    assert.equal(await step.check(conn), true, '补齐后 check 必须 true');

    const meta = await columnMeta(conn, FIXTURE_DB, 'document_chunks', 'content');
    assert.equal(meta.COLUMN_TYPE, 'longtext', '补出的列必须 LONGTEXT');
    assert.equal(meta.IS_NULLABLE, 'YES', '补出的列必须可空');
    assert.equal(meta.COLUMN_COMMENT, '分块内容', '补列注释 = v2 建表原文（col.add 同款）');
    assert.equal(await scalar(conn, 'SELECT COUNT(*) FROM document_chunks'), 2, '补列不许动数据行');

    const sqlLog2 = [];
    await step.migrate(guardConnection(conn, sqlLog2));
    assert.deepEqual(
      sqlLog2.filter(isDdlSql).map((s) => s.replace(/\s+/g, ' ').slice(0, 160)),
      [],
      `D4 修复后第二次 migrate 必须零 DDL，实际：${sqlLog2.filter(isDdlSql).join(' | ')}`,
    );
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});

// ==================== D5/D6（#1332 five-e 可选 5：content 的两个未覆盖分支）====================
// ⑤ 的 content 分支有四条路：列缺⇒ADD / 族内⇒MODIFY 扩宽 / 「族内仅可空性不符」⇒MODIFY 放宽 /
// 族外⇒显式报错。D4 钉了第一条，既有收敛路径只碰「TEXT→LONGTEXT 扩宽」；D5/D6 补钉后两条。

test('D5 content 是族外类型（INT）：check false ⇒ migrate 抛显式错误（消息含 content 与文本/字符族）且列形状原样不动、零 DDL（five-e 可选 5 前半）', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    const step = await buildConvergedFixture(conn);

    // 注入族外类型：先把行值改成可转（严格模式下 longtext→INT 只过数字串），再 MODIFY 成 INT NULL。
    // 取证边界：工单举例的 JSON 在本机 MariaDB 11.7 构不成「族外」——JSON 是 longtext 别名，
    // INFORMATION_SCHEMA 报 COLUMN_TYPE=longtext（落在 CONTENT_WIDENABLE_TYPE_RE 族内）；
    // 工单同句允许的 INT 才是真族外（实测：报 int(11)，normalize 后 int）。
    await conn.execute(`UPDATE document_chunks SET content = '77'`);
    await conn.execute('ALTER TABLE document_chunks MODIFY COLUMN content INT NULL');
    const broken = await columnMeta(conn, FIXTURE_DB, 'document_chunks', 'content');
    assert.equal(normalizeColumnType(broken.COLUMN_TYPE), 'int', '前置：content 已是 INT（族外类型）');
    assert.equal(await step.check(conn), false, 'content 类型 int vs 规格 longtext ⇒ check 必须判 pending');

    const sqlLog = [];
    let migrateErr = null;
    try {
      await step.migrate(guardConnection(conn, sqlLog));
    } catch (err) {
      migrateErr = err;
    }
    assert.ok(migrateErr, '族外类型硬转 LONGTEXT 是语义强转：必须抛显式错误（判据 10，不硬转不假装完成）');
    assert.match(migrateErr.message, /document_chunks\.content/, '错误消息必须点明 document_chunks.content');
    assert.match(migrateErr.message, /文本\/字符族/, '错误消息必须点明「文本/字符族」判定语义');
    assert.ok(
      !sqlLog.some((sql) => /ADD COLUMN content|MODIFY COLUMN content/i.test(sql)),
      `族外只报错不改列，不得偷发 content DDL，实际：${sqlLog.filter((s) => /content/i.test(s)).join(' | ')}`,
    );
    assert.deepEqual(
      sqlLog.filter(isDdlSql).map((s) => s.replace(/\s+/g, ' ').slice(0, 160)),
      [],
      `D5 标题写「零 DDL」：族外抛错前不该发任何 DDL，实际：${sqlLog.filter(isDdlSql).join(' | ')}`,
    );
    assertNoDestructiveSql(sqlLog, 'D5 族外显式失败');

    const still = await columnMeta(conn, FIXTURE_DB, 'document_chunks', 'content');
    assert.equal(normalizeColumnType(still.COLUMN_TYPE), 'int', '列类型必须仍是 int（显式失败 ≠ 偷转 LONGTEXT）');
    assert.equal(still.IS_NULLABLE, 'YES', '可空性也没被动过');
    assert.equal(await step.check(conn), false, '显式失败后状态不变，check 仍 pending');
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});

test('D6 content 是 LONGTEXT NOT NULL（族内、仅可空性不符）：check false ⇒ migrate 发 MODIFY … LONGTEXT NULL ⇒ check true、数据不丢、二次零 DDL（five-e 可选 5 后半）', { skip: SKIP }, async () => {
  const root = await openRoot();
  let conn = null;
  try {
    await recreateIsolatedDb(root, FIXTURE_DB);
    conn = await openDrillDb(FIXTURE_DB);
    const step = await buildConvergedFixture(conn);

    // 注入：类型仍是 longtext（族内），只有可空性换成 NOT NULL（与 D1 同构，但落在 content 分支）。
    await conn.execute('ALTER TABLE document_chunks MODIFY COLUMN content LONGTEXT NOT NULL');
    const broken = await columnMeta(conn, FIXTURE_DB, 'document_chunks', 'content');
    assert.equal(normalizeColumnType(broken.COLUMN_TYPE), 'longtext', '前置：类型仍 longtext（族内）');
    assert.equal(broken.IS_NULLABLE, 'NO', '前置：NOT NULL 已注入');
    assert.equal(await step.check(conn), false, '仅可空性不符 ⇒ check（hasColumnDefinition 核可空）必须判 pending');

    const [rowsBefore] = await conn.execute('SELECT id, content FROM document_chunks ORDER BY id');

    const sqlLog = [];
    await step.migrate(guardConnection(conn, sqlLog));
    assertNoDestructiveSql(sqlLog, 'D6 放宽 migrate');
    const contentDdl = sqlLog.filter((s) => /MODIFY COLUMN content/i.test(s));
    assert.equal(contentDdl.length, 1, `content 放宽必须恰好一条 MODIFY：${contentDdl.join(' | ')}`);
    assert.match(contentDdl[0], /MODIFY COLUMN content LONGTEXT NULL/i, '族内仅可空性不符 ⇒ 必须发放宽 MODIFY（扩宽方向）');
    assert.equal(await step.check(conn), true, '放宽后 check 必须 true');

    const relaxed = await columnMeta(conn, FIXTURE_DB, 'document_chunks', 'content');
    assert.equal(relaxed.COLUMN_TYPE, 'longtext', '列类型仍是 longtext');
    assert.equal(relaxed.IS_NULLABLE, 'YES', '列必须变可空');

    const [rowsAfter] = await conn.execute('SELECT id, content FROM document_chunks ORDER BY id');
    assert.deepEqual(rowsAfter, rowsBefore, '放宽可空不许改写既有数据（两行正文逐字不变）');

    const sqlLog2 = [];
    await step.migrate(guardConnection(conn, sqlLog2));
    assert.deepEqual(
      sqlLog2.filter(isDdlSql).map((s) => s.replace(/\s+/g, ' ').slice(0, 160)),
      [],
      `D6 修复后第二次 migrate 必须零 DDL，实际：${sqlLog2.filter(isDdlSql).join(' | ')}`,
    );
  } finally {
    if (conn) await conn.end().catch(() => {});
    await dropIsolatedDb(root, FIXTURE_DB);
    await root.end().catch(() => {});
  }
});
