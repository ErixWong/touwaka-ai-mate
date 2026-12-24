/**
 * Standard Mgr Service - 标准管理核心服务
 *
 * === 唯一写入口 ===
 * `writeAnchorResult()` 是本模块中所有引用记录写入的唯一入口。
 * 三个调用方（清洗 agent 工具、回填流程、人工修正 handler）共用此方法。
 *
 * === 幂等键 ===
 * UNIQUE (source_revision_id, source_outline_id, occurrence_index)
 *
 * === 企业分类标签（正式设计） ===
 * enterprise_id 标记标准归属的主机厂客户，用于分类展示与归属推断，不承担权限隔离。
 * 平台为单租户供应商内部共用，查询不按 enterprise_id 过滤，标准统一可见。
 * 标准创建/更新保留企业花名册存在性与启用状态校验；引用写入仅校验 standard 实际存在。
 *
 * === 状态管理 ===
 * 使用"status 列 + 常量 + 单点转换函数"模式，不引入状态机引擎。
 */

import logger from '../../../lib/logger.js';
import Utils from '../../../lib/utils.js';
import { newId } from '../../../lib/id.js';
import jwt from 'jsonwebtoken';
import DocAccessService from '../../../lib/doc-access-service.js';
import AttachmentService from '../../../server/services/attachment.service.js';
import { getSystemUserSession } from '../../../lib/system-account.js';
import { Op } from 'sequelize';
import { DEFAULT_PROMPT, ANCHOR_EXPERT_MAX_TOOL_ROUNDS } from '../../../scripts/setup-anchor-expert.mjs';

// R18-2: 清洗总超时 15→30 分钟（长标准 + 读写交替策略下 15 分钟偏紧）
// 单篇清洗的绝对上限。计时从提交就开始走，所以上游拥塞时不能取太小；
// 批量纳管（一次提交几十篇）在并发上限下会排队，30 分钟会把后面的一批误杀。
const CLEAN_TIMEOUT_MS = (() => {
  const raw = parseInt(process.env.STANDARD_CLEAN_TIMEOUT_MS, 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 30 * 60 * 1000;
})();
const TASK_TOKEN_EXPIRY = '4h'; // 后台任务 token 有效期（需长于清洗超时）
const DOCUMENT_IN_FLIGHT_STATUSES = [
  'pending_ocr',
  'ocr_processing',
  'pending_clean',
  'pending_outline',
  'pending_chunk',
  'pending_embedding',
];

// ============================================================
// 常量
// ============================================================

/** 引用记录状态 */
export const REF_STATUS = {
  VALID: 'valid',
  SUSPECTED: 'suspected',
  GAP: 'gap',
  INVALID: 'invalid',
};

/** 引用记录来源 */
export const REF_SOURCE = {
  AUTO: 'auto',
  USER_CONFIRMED: 'user_confirmed',
  MANUAL: 'manual',
  AUTO_BACKFILL: 'auto_backfill',
};

/** 锚点构建状态 */
export const ANCHOR_BUILD_STATUS = {
  PENDING: 'pending',
  PROCESSING: 'processing',
  DONE: 'done',
  ERROR: 'error',
};

/** 引用类型 */
export const REF_TYPE = {
  EXPLICIT: 'explicit',
  IMPLICIT: 'implicit',
};

/**
 * 锚点格式匹配正则（R2-5）
 *
 * 匹配锚点标签 <docid+revid> 或 <docid+revid+outlineid>
 * 其中各部分均为非空、不含尖括号和加号的字符串。
 */
const ANCHOR_PATTERN = /<[^<>+]+\+[^<>+]+(?:\+[^<>]+)?>/g;

/**
 * 人工来源集合（用于统计人工修正次数和最后修正人/时间）
 */
const MANUAL_SOURCES = new Set([REF_SOURCE.MANUAL, REF_SOURCE.USER_CONFIRMED]);

/**
 * 判断一个状态转换是否合法
 *
 * 规则（R3-1 修正，R3-7 收口）：
 * - 新建记录：任意来源可写任意状态（保护对象是已有记录，不是新建记录）
 * - 人工来源（manual/user_confirmed）：可覆盖任何状态
 * - auto_backfill：仅允许 gap 记录或状态不变（R4-3 PM 决策：回填输入域只有 gap）
 * - invalid → *：仅人工/auto_backfill
 * - valid → *：auto 不允许改写（版本冻结）
 * - suspected → valid：auto 不允许（需人工确认）
 * - 其余 transition：auto 来源允许（gap↔suspected, suspected→invalid 等）
 *
 * @param {string|null} fromStatus - 当前状态（null=新建）
 * @param {string} toStatus - 目标状态
 * @param {string} source - 来源类型
 * @returns {{ allowed: boolean, reason?: string }}
 */
function validateStatusTransition(fromStatus, toStatus, source) {
  // R3-1：新建记录任意来源可写任意状态
  // 保护对象是"已有记录的稳定性"（版本冻结），不是"新建记录的纯洁性"
  // auto 必须能落 gap/suspected/invalid，否则治理体系无数据
  if (!fromStatus) {
    return { allowed: true };
  }

  // 状态不变：始终允许
  if (fromStatus === toStatus) return { allowed: true };

  // 人工来源可以覆盖任何状态
  if (MANUAL_SOURCES.has(source)) return { allowed: true };

  // auto_backfill 仅允许 gap 记录或状态不变（R4-3 PM 决策：回填输入域只有 gap）
  // 不得改写 valid（人工确认过的）/ invalid（人工判定错误）/ suspected（首洗标记）
  if (source === REF_SOURCE.AUTO_BACKFILL) {
    if (fromStatus === REF_STATUS.GAP || fromStatus === toStatus) return { allowed: true };
    return {
      allowed: false,
      reason: `auto_backfill can only operate on 'gap' records (current: ${fromStatus}).`,
    };
  }

  // invalid → 任何状态：只有人工/auto_backfill 来源允许（已在上方覆盖）
  if (fromStatus === REF_STATUS.INVALID) {
    return {
      allowed: false,
      reason: `Only manual/auto_backfill sources can move a record out of 'invalid'. Source '${source}' is not allowed.`,
    };
  }

  // valid → 任何改变：auto 不允许改写已有 valid 记录（版本冻结）
  if (fromStatus === REF_STATUS.VALID && toStatus !== REF_STATUS.VALID) {
    return {
      allowed: false,
      reason: `Auto source cannot change a 'valid' record. Only manual/user_confirmed/auto_backfill can override.`,
    };
  }

  // suspected → valid：auto 不允许（需人工确认），auto_backfill/人工 已在上面放行
  if (fromStatus === REF_STATUS.SUSPECTED && toStatus === REF_STATUS.VALID) {
    return {
      allowed: false,
      reason: `Auto source cannot confirm a 'suspected' record to 'valid'. Manual review or auto_backfill required.`,
    };
  }

  // 其余 transition：auto 来源允许（gap↔suspected, suspected→invalid 等）
  return { allowed: true };
}

/**
 * R15-2：归一化 source_text 用于去重比较。
 * 去掉常见前缀（"本标准""国标""标准"）、空格、标点符号，统一大小写。
 * 使 "本标准3.10.2条规定的高温试验" 和 "3.10.2条规定的高温试验" 归一到同一字符串。
 */
function _normalizeSourceText(text) {
  if (!text) return '';
  return text
    .replace(/^本标准/g, '')
    .replace(/^本规范/g, '')
    .replace(/^标准/g, '')
    .replace(/[\s,，。．.、/\\-]+/g, '')
    .replace(/^应符合/g, '')
    .replace(/^按/g, '')
    .replace(/^见/g, '')
    .toLowerCase();
}

/**
 * R17-2（A 方案）：ID 混淆字符归一化 —— 用于 LLM 抄写 ID 时的容错比较。
 *
 * base36 ID 中 0/o、1/i/l 视觉相似，LLM 生成工具参数时可能把 o 写成 0、i/l 写成 1。
 * 归一化规则：0/o → '0'，1/i/l → '1'，其余字符原样（大小写不敏感，统一小写）。
 * 例：mspo71uf0bzgnwlwvg5v → msp071uf0bzgnwlwvg5v（0/o 相同位归一后相等）
 */
function _normalizeConfusableId(id) {
  if (!id) return '';
  return String(id)
    .toLowerCase()
    .replace(/[0o]/g, '0')
    .replace(/[1il]/g, '1');
}

// 正在本进程内跑清洗的标准 id。**必须是模块级**：handler 与 clock job 各自
// `new StandardMgrService(db)`，挂在实例上会变成两套互不相干的集合，
// watcher 就会把兄弟实例正在跑的清洗当孤儿回收掉（实测把 26 篇在跑的清洗打断）。
const activeCleaningJobs = new Set();

class StandardMgrService {
  constructor(db) {
    this.db = db;
    this.docAccessService = new DocAccessService(db);
    this.attachmentService = new AttachmentService(db);
  }

  // ============================================================
  // R15-6: deleteAutoRefAnchors — 清洗前置删除 auto 记录
  // ============================================================

  /**
   * 删除指定标准/版本的 auto + auto_backfill 引用记录。
   * manual / user_confirmed 记录永久保留。
   *
   * @param {string} standardId
   * @param {string} revisionId - 限定版本范围（source_revision_id）
   * @param {string[]} [outlineIds] - 仅删除指定章节；省略时保持历史上的全量删除行为
   * @returns {Promise<number>} 删除条数
   */
  async deleteAutoRefAnchors(standardId, revisionId, outlineIds) {
    const RefAnchor = this._refAnchor();
    const where = {
      standard_id: standardId,
      source_revision_id: revisionId,
      source: [REF_SOURCE.AUTO, REF_SOURCE.AUTO_BACKFILL],
    };

    if (outlineIds !== undefined) {
      if (!Array.isArray(outlineIds)) {
        throw new TypeError('outlineIds must be an array when provided');
      }
      if (outlineIds.length === 0) {
        logger.info(
          `[standard-mgr] deleteAutoRefAnchors: standard=${standardId} revision=${revisionId} ` +
          'no sections require cleaning, deleted=0 rows'
        );
        return 0;
      }
      where.source_outline_id = { [Op.in]: outlineIds };
    }

    const deleted = await RefAnchor.destroy({ where });
    logger.info(
      `[standard-mgr] deleteAutoRefAnchors: standard=${standardId} revision=${revisionId} ` +
      `deleted=${deleted} rows`
    );
    return deleted;
  }

  /**
   * 计算本次清洗要处理的章节，以及可以明确跳过的章节。
   *
   * 章节级副本只有在同一 revision 且 source_text_hash 与当前 outline 的
   * text_hash 一致时才算完成。没有成功清洗时间时不信任任何历史数据，首次
   * 清洗自然退化为全量；之后无副本、hash 变化的章节都视为新增/变更/上次
   * 未完成，必须重新交给 agent。
   */
  async _getCleaningPlan(standardId, revisionId, lastAnchorBuildAt) {
    const DocOutline = this.db.getModel('document_outline');
    const AnchoredSection = this._anchoredSection();
    const outlines = await DocOutline.findAll({
      where: { revision_id: revisionId },
      attributes: ['id', 'title', 'text_hash'],
      order: [['seq', 'ASC']],
      raw: true,
    });

    if (!lastAnchorBuildAt) {
      return {
        outlineIds: outlines.map(outline => outline.id),
        skippedSections: [],
      };
    }

    const anchoredSections = await AnchoredSection.findAll({
      where: {
        standard_id: standardId,
        revision_id: revisionId,
      },
      attributes: ['outline_id', 'source_text_hash'],
      raw: true,
    });
    const anchoredByOutline = new Map(
      anchoredSections.map(section => [section.outline_id, section])
    );
    const outlineIds = [];
    const skippedSections = [];

    for (const outline of outlines) {
      const anchored = anchoredByOutline.get(outline.id);
      // anchored_section 只有成功生成过副本才存在；没有它表示新章节或上次
      // 清洗在写出该章节副本前中断。hash 不一致则说明正文已变更，旧 auto
      // 锚点对应的是旧文本，也必须删除后重洗。只有 hash 一致的副本可复用。
      const isCompleted = Boolean(anchored) && anchored.source_text_hash === outline.text_hash;
      if (isCompleted) {
        skippedSections.push({
          outline_id: outline.id,
          title: outline.title || '',
        });
      } else {
        outlineIds.push(outline.id);
      }
    }

    return { outlineIds, skippedSections };
  }

  // ============================================================
  // 模型引用
  // ============================================================

  _appStandard() { return this.db.getModel('app_standard'); }
  _refAnchor() { return this.db.getModel('app_standard_ref_anchor'); }
  _anchoredSection() { return this.db.getModel('app_standard_anchored_section'); }
  _enterprise() { return this.db.getModel('app_enterprise'); }

  // ============================================================
  // P1-2: writeAnchorResult — 唯一写入口
  // ============================================================

  /**
   * R17-2（A 方案）：ID 混淆字符容错解析。
   *
   * LLM 抄写 base36 ID 时可能把 o↔0、i↔1↔l 看混（如 mspo71... → msp071...）。
   * 规则：
   *   1. 精确查找优先（正常路径不受影响，杜绝误匹配）
   *   2. 精确无命中才触发归一化比较（_normalizeConfusableId：0/o→0，1/i/l→1）
   *   3. 恰好 1 个候选 → 采用并告警；多个候选 → 抛错拒绝猜测
   *
   * @param {object} model - Sequelize 模型（主键 id，含 id 字段）
   * @param {string} id - 传入 ID
   * @param {object} [opts] - { where: 附加过滤条件 }
   * @returns {Promise<string|null>} 解析后的真实 ID；无匹配返回 null
   */
  async _resolveConfusableId(model, id, opts = {}) {
    if (!id) return null;

    // 1. 精确查找优先
    const exact = await model.findByPk(id, { raw: true });
    if (exact) return id;

    // 2. 混淆归一化比较
    const normInput = _normalizeConfusableId(id);
    const all = await model.findAll({ where: opts.where || {}, raw: true });
    const matches = all.filter(s => _normalizeConfusableId(s.id) === normInput);

    if (matches.length === 1) {
      logger.warn(
        `[standard-mgr] ID 混淆容错: "${id}" → "${matches[0].id}" (o/0、i/1/l 归一化匹配)`
      );
      return matches[0].id;
    }
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous id "${id}": matches ${matches.map(m => m.id).join(', ')}, refusing to guess`
      );
    }
    return null;
  }

  /**
   * R15-2：在同 outline 中查找语义匹配的已有记录。
   *
   * 判定逻辑：
   * 1. 遍历同 outline 下全部已有记录
   * 2. 若已有记录有 target_outline_id（内部引用/已定位 valid）且与新 target 相同 → 匹配
   * 3. 若已有记录的归一化 source_text 包含新 source_text 或被新 source_text 包含 → 匹配
   *
   * 仅匹配一条（最相似），无匹配返回 null。
   */
  async _findDedupCandidate(RefAnchor, source_revision_id, source_outline_id, source_text, target_outline_id, tx) {
    const allExisting = await RefAnchor.findAll({
      where: { source_revision_id, source_outline_id },
      order: [['occurrence_index', 'ASC']],
      transaction: tx,
      raw: true,
    });
    if (!allExisting.length) return null;

    const normNew = _normalizeSourceText(source_text);

    for (const rec of allExisting) {
      // 同 target（内部引用/已定位 valid）
      if (target_outline_id && rec.target_outline_id && target_outline_id === rec.target_outline_id) {
        return rec;
      }
      // 归一化 source_text 互相包含
      const normOld = _normalizeSourceText(rec.source_text);
      if (normNew && normOld) {
        if (normNew.includes(normOld) || normOld.includes(normNew)) {
          return rec;
        }
      }
    }
    return null;
  }

  /**
   * 写入一个引用的完整判断结果
   *
   * 幂等键：(source_revision_id, source_outline_id, occurrence_index)
   * 同事务写：引用记录 + 带锚点副本 + 标准汇总计数
   *
   * 企业维度为分类标签，不承担权限隔离；引用写入仅校验 standard 实际存在。
   * R2-5：修复 anchor_count、双重 rollback、人工治理字段
   * R2-9：状态转换校验改为真实规则
   *
   * @param {object} params
   * @param {string} params.standard_id - 标准 ID（app_standard.id）
   * @param {string} params.source_revision_id - 来源 revision ID
   * @param {string} params.source_outline_id - 来源 outline ID
   * @param {number} params.occurrence_index - 同 section 内出现序号（从 0 开始）
   * @param {string} params.source_text - 原始引用文本
   * @param {string} [params.context_text] - 引用上下文文本
   * @param {string} params.ref_type - 引用类型：explicit | implicit
   * @param {string} params.status - 引用状态：valid | suspected | gap | invalid
   * @param {string} params.source - 来源：auto | user_confirmed | manual | auto_backfill
   * @param {string} [params.target_document_id] - 目标文档 ID
   * @param {string} [params.target_revision_id] - 目标 revision ID
   * @param {string} [params.target_outline_id] - 目标 outline ID
   * @param {object} [params.candidates_json] - 候选列表 JSON
   * @param {string} [params.status_reason] - 状态原因说明
   * @param {string} [params.anchored_text] - 带锚点副本的文本（如有）
   * @param {string} [params.source_text_hash] - 来源文本 hash
   * @param {string} [params.user_id] - 操作用户 ID（人工修正时传入）
   * @returns {Promise<object>} { ref_anchor, anchored_section, standard }
   */
  async writeAnchorResult(params) {
    // R17-2：用 let 解构，允许容错解析后重新赋值（standard_id/revision_id/outline_id）
    let {
      standard_id,
      source_revision_id,
      source_outline_id,
      occurrence_index,
      source_text,
      context_text = null,
      ref_type,
      status,
      source,
      target_document_id = null,
      target_revision_id = null,
      target_outline_id = null,
      candidates_json = null,
      status_reason = null,
      anchored_text = null,
      source_text_hash = null,
      user_id = null,
    } = params;

    // ---- 参数校验 ----
    if (!standard_id) throw new Error('standard_id is required');
    if (!source_revision_id) throw new Error('source_revision_id is required');
    if (!source_outline_id) throw new Error('source_outline_id is required');
    if (occurrence_index == null || occurrence_index < 0) throw new Error('occurrence_index is required (>= 0)');
    if (!source_text) throw new Error('source_text is required');
    if (!ref_type || ![REF_TYPE.EXPLICIT, REF_TYPE.IMPLICIT].includes(ref_type)) {
      throw new Error(`Invalid ref_type: ${ref_type}`);
    }
    if (!status || ![REF_STATUS.VALID, REF_STATUS.SUSPECTED, REF_STATUS.GAP, REF_STATUS.INVALID].includes(status)) {
      throw new Error(`Invalid status: ${status}`);
    }
    if (!source || ![REF_SOURCE.AUTO, REF_SOURCE.USER_CONFIRMED, REF_SOURCE.MANUAL, REF_SOURCE.AUTO_BACKFILL].includes(source)) {
      throw new Error(`Invalid source: ${source}`);
    }

    // ---- 标准存在性校验（R17-2：混淆字符容错） ----
    const AppStandard = this._appStandard();

    // R17-2（A 方案）：精确查找失败时，用 0/o、1/i/l 混淆归一化匹配库内标准 ID。
    // 仅"精确无命中"才触发；多候选时拒绝猜测（抛错），绝不静默选一个。
    const resolvedStandardId = await this._resolveConfusableId(
      AppStandard, standard_id, { where: {} }
    );
    if (!resolvedStandardId) throw new Error(`Standard not found: ${standard_id}`);
    standard_id = resolvedStandardId;

    const standard = await AppStandard.findByPk(standard_id, { raw: true });
    if (!standard) throw new Error(`Standard not found: ${standard_id}`);

    // 企业维度为分类标签，不承担权限隔离。
    // 此处仅校验 standard 实际存在，不校验企业归属权限。

    // R2-8/N8：目标文档权限校验从 warn 升级为阻断
    if (target_document_id && user_id) {
      const canRead = await this.docAccessService.canRead(target_document_id, user_id);
      if (!canRead) {
        throw new Error(`User ${user_id} does not have read access to target document ${target_document_id}`);
      }
    }

    // R15：source_outline_id 有效性校验 —— 防止 Agent 编造不存在的 ID
    // R17-2：同样做混淆字符容错（o↔0、i↔1↔l）
    const DocOutline = this.db.getModel('document_outline');
    const resolvedOutlineId = await this._resolveConfusableId(
      DocOutline, source_outline_id, { where: {} }
    );
    if (!resolvedOutlineId) {
      throw new Error(`source_outline_id "${source_outline_id}" 不存在，请从 list_revision_sections 返回值中逐字复制 outline_id，禁止自行编造`);
    }
    source_outline_id = resolvedOutlineId;

    // R17-2：source_revision_id 混淆字符容错（写入前解析为真实 ID）
    const DocumentRevision = this.db.getModel('document_revision');
    const resolvedRevisionId = await this._resolveConfusableId(
      DocumentRevision, source_revision_id, { where: {} }
    );
    if (!resolvedRevisionId) {
      throw new Error(`source_revision_id "${source_revision_id}" 不存在`);
    }
    source_revision_id = resolvedRevisionId;

    // ---- 事务写入 ----
    const tx = await this.db.sequelize.transaction();
    try {
      const RefAnchor = this._refAnchor();
      const AnchoredSection = this._anchoredSection();

      // 1. 查找现有记录（幂等键）
      let effectiveIndex = occurrence_index;
      let existing = await RefAnchor.findOne({
        where: { source_revision_id, source_outline_id, occurrence_index: effectiveIndex },
        transaction: tx,
      });

      let refAnchor;
      if (existing) {
        // 索引冲突检测：同一槽位被不同引用占用
        if (existing.source_text !== source_text) {
          // R15-2：语义去重检查（同 outline + 同 target 或归一化同义 source_text → 更新原记录）
          const dedupMatch = await this._findDedupCandidate(
            RefAnchor, source_revision_id, source_outline_id,
            source_text, target_outline_id, tx
          );
          if (dedupMatch) {
            logger.info(
              `[standard-mgr] writeAnchorResult: semantic dedup merged ` +
              `(outline=${source_outline_id}, dedupWith=#${dedupMatch.occurrence_index} "${dedupMatch.source_text.substring(0,30)}", ` +
              `new="${source_text.substring(0,30)}")`
            );
            existing = dedupMatch;
          } else {
            // 无匹配 → 自动跳到 max+1
            const maxRow = await RefAnchor.findOne({
              where: { source_revision_id, source_outline_id },
              attributes: ['occurrence_index'],
              order: [['occurrence_index', 'DESC']],
              transaction: tx,
            });
            effectiveIndex = (maxRow?.occurrence_index ?? -1) + 1;
            logger.info(
              `[standard-mgr] writeAnchorResult: occurrence_index conflict detected ` +
              `(outline=${source_outline_id}, existing #${occurrence_index}="${existing.source_text.substring(0,30)}", ` +
              `new="${source_text.substring(0,30)}") → auto-bumped to #${effectiveIndex}`
            );
            // 确认新槽位不冲突（理论上不会，但做防御性检查）
            const newSlotExisting = await RefAnchor.findOne({
              where: { source_revision_id, source_outline_id, occurrence_index: effectiveIndex },
              transaction: tx,
            });
            if (newSlotExisting && newSlotExisting.source_text !== source_text) {
              throw new Error(
                `occurrence_index conflict after auto-bump: slot #${effectiveIndex} also occupied by different reference`
              );
            }
            if (newSlotExisting) {
              // 新槽位已有同 source_text 的记录 → 按更新逻辑继续
              existing = newSlotExisting;
            } else {
              existing = null;
            }
          }
        }
      }

      if (existing) {
        // R2-9：状态转换校验（真实规则）
        const transition = validateStatusTransition(existing.status, status, source);
        if (!transition.allowed) {
          throw new Error(
            `Invalid status transition for ref_anchor ${existing.id}: ${transition.reason}`
          );
        }

        await existing.update({
          standard_id,
          source_text,
          context_text,
          ref_type,
          status,
          source,
          target_document_id,
          target_revision_id,
          target_outline_id,
          candidates_json,
          status_reason,
          updated_at: new Date(),
        }, { transaction: tx });
        refAnchor = existing;
      } else {
        // R2-9：新建记录状态合法性校验
        const transition = validateStatusTransition(null, status, source);
        if (!transition.allowed) {
          throw new Error(`Cannot create ref_anchor: ${transition.reason}`);
        }

        refAnchor = await RefAnchor.create({
          id: newId('standard_ref_anchor'),
          standard_id,
          source_revision_id,
          source_outline_id,
          occurrence_index: effectiveIndex,
          source_text,
          context_text,
          ref_type,
          status,
          source,
          target_document_id,
          target_revision_id,
          target_outline_id,
          candidates_json,
          status_reason,
          retry_count: 0,
          created_by: user_id,
        }, { transaction: tx });
      }

      // 2. 写入/更新带锚点副本
      // R2-5：anchor_count 使用真实锚点正则 ANCHOR_PATTERN
      let anchoredSection = null;
      if (anchored_text != null) {
        const anchorCount = (anchored_text.match(ANCHOR_PATTERN) || []).length;

        const existingSection = await AnchoredSection.findOne({
          where: { revision_id: source_revision_id, outline_id: source_outline_id },
          transaction: tx,
        });

        if (existingSection) {
          await existingSection.update({
            anchored_text,
            source_text_hash,
            anchor_count: anchorCount,
            updated_at: new Date(),
          }, { transaction: tx });
          anchoredSection = existingSection;
        } else {
          anchoredSection = await AnchoredSection.create({
            id: newId('anchored_section'),
            standard_id,
            revision_id: source_revision_id,
            outline_id: source_outline_id,
            anchored_text,
            source_text_hash,
            anchor_count: anchorCount,
          }, { transaction: tx });
        }
      }

      // 3. 更新标准汇总计数（R2-5：同时更新人工治理字段）
      await this._refreshStandardCounts(standard_id, tx, source, user_id);

      await tx.commit();

      // 重新读取以获取最新状态
      const updatedStandard = await AppStandard.findByPk(standard_id, { raw: true });

      return {
        ref_anchor: refAnchor.toJSON ? refAnchor.toJSON() : refAnchor,
        anchored_section: anchoredSection ? (anchoredSection.toJSON ? anchoredSection.toJSON() : anchoredSection) : null,
        standard: updatedStandard,
      };
    } catch (error) {
      // R2-5：统一在 catch 中 rollback，不在内部提前 rollback
      await tx.rollback();
      throw error;
    }
  }

  /**
   * 刷新标准的汇总计数
   *
   * R2-5：当本次写入为人工来源时同步更新 last_manual_fix_at / last_manual_fix_by。
   * 对于 _refreshStandardCounts 的批量重建场景（source=null），按存量数据统计。
   *
   * @param {string} standardId
   * @param {object} transaction
   * @param {string|null} source - 本次写入的来源（null=批量重建，不清零治理时间）
   * @param {string|null} userId - 本次操作人
   */
  async _refreshStandardCounts(standardId, transaction, source = null, userId = null) {
    const RefAnchor = this._refAnchor();
    const AppStandard = this._appStandard();

    const counts = await RefAnchor.findAll({
      where: { standard_id: standardId },
      attributes: [
        [this.db.sequelize.fn('COUNT', this.db.sequelize.col('id')), 'total'],
        [this.db.sequelize.fn('SUM', this.db.sequelize.literal(`CASE WHEN status = '${REF_STATUS.VALID}' THEN 1 ELSE 0 END`)), 'valid'],
        [this.db.sequelize.fn('SUM', this.db.sequelize.literal(`CASE WHEN status = '${REF_STATUS.SUSPECTED}' THEN 1 ELSE 0 END`)), 'suspected'],
        [this.db.sequelize.fn('SUM', this.db.sequelize.literal(`CASE WHEN status = '${REF_STATUS.GAP}' THEN 1 ELSE 0 END`)), 'gap'],
        [this.db.sequelize.fn('SUM', this.db.sequelize.literal(`CASE WHEN status = '${REF_STATUS.INVALID}' THEN 1 ELSE 0 END`)), 'invalid'],
      ],
      raw: true,
      transaction,
    });

    const c = counts[0];
    const hasSuspectedOrGapOrInvalid = (c.suspected > 0 || c.gap > 0 || c.invalid > 0);

    const hasManualFix = await RefAnchor.findOne({
      where: {
        standard_id: standardId,
        source: [REF_SOURCE.MANUAL, REF_SOURCE.USER_CONFIRMED],
      },
      raw: true,
      transaction,
    });

    const manualFixCount = await RefAnchor.count({
      where: {
        standard_id: standardId,
        source: [REF_SOURCE.MANUAL, REF_SOURCE.USER_CONFIRMED],
      },
      transaction,
    });

    const updateData = {
      reference_count: c.total || 0,
      valid_reference_count: c.valid || 0,
      suspected_reference_count: c.suspected || 0,
      gap_reference_count: c.gap || 0,
      invalid_reference_count: c.invalid || 0,
      needs_review: hasSuspectedOrGapOrInvalid ? 1 : 0,
      has_manual_fix: !!hasManualFix ? 1 : 0,
      manual_fix_count: manualFixCount || 0,
      updated_at: new Date(),
    };

    // R2-5：人工治理字段——仅当本次写入为人工来源时更新治理时间/人
    // 批量重建（source=null）不动治理时间，避免全量刷新误写
    if (source && MANUAL_SOURCES.has(source)) {
      updateData.last_manual_fix_at = new Date();
      if (userId) {
        updateData.last_manual_fix_by = userId;
      }
    }

    await AppStandard.update(updateData, { where: { id: standardId }, transaction });
  }

  // ============================================================
  // 企业分类标签查询（正式设计）
  //
  // - listAllStandards / getStandard / findStandards：正式不按 enterprise_id 过滤
  // - 平台为单租户供应商内部共用，enterprise_id 仅用于标准分类与展示
  // ============================================================

  /**
   * 列出所有标准（企业维度为分类标签，查询不按 enterprise_id 过滤）
   *
   * @param {object} [options]
   * @param {string} [options.standard_type]
   * @param {number} [options.is_active] 默认 1
   * @returns {Promise<Array>}
   */
  async listAllStandards(options = {}) {
    const AppStandard = this._appStandard();
    const Document = this.db.getModel('document');
    const where = {};

    if (options.is_active !== undefined) {
      where.is_active = options.is_active;
    } else {
      where.is_active = 1;
    }

    if (options.standard_type) {
      where.standard_type = options.standard_type;
    }

    const standards = await AppStandard.findAll({
      where,
      order: [['created_at', 'DESC']],
      raw: true,
    });

    // R2-8: 附上文档的 current_revision_id，用于前端版本差异提示
    if (standards.length > 0) {
      const docIds = [...new Set(standards.map(s => s.document_id).filter(Boolean))];
      const docs = await Document.findAll({
        where: { id: docIds },
        attributes: ['id', 'current_revision_id'],
        raw: true,
      });
      const docMap = {};
      for (const d of docs) docMap[d.id] = d.current_revision_id;

      for (const s of standards) {
        s.document_current_revision_id = docMap[s.document_id] || null;
      }
    }

    return standards;
  }

  /**
   * 获取单个标准详情
   *
   * 企业维度为分类标签，查询不按 enterprise_id 过滤。
   */
  async getStandard(standardId) {
    const AppStandard = this._appStandard();
    const Document = this.db.getModel('document');

    const standard = await AppStandard.findOne({
      where: { id: standardId },
      raw: true,
    });

    // R2-8: 附上文档的 current_revision_id + 标题 + 版本标签（基础信息展示用）
    if (standard && standard.document_id) {
      const doc = await Document.findByPk(standard.document_id, {
        attributes: ['current_revision_id', 'title'],
        raw: true,
      });
      standard.document_current_revision_id = doc ? doc.current_revision_id : null;
      standard.document_title = doc ? doc.title : null;

      // R17-3: 当前版本标签（revision_label）基于标准的 current_revision_id
      // （一文档多版本：标准可能纳管了历史版本，如 2018，不能用文档平台最新版 2021 的 label）
      const labelRevisionId = standard.current_revision_id || (doc ? doc.current_revision_id : null);
      if (labelRevisionId) {
        const DocRevision = this.db.getModel('document_revision');
        const rev = await DocRevision.findByPk(labelRevisionId, {
          attributes: ['revision_label'],
          raw: true,
        });
        standard.current_revision_label = rev ? rev.revision_label : null;
      } else {
        standard.current_revision_label = null;
      }
    }

    return standard;
  }

  /**
   * 获取标准当前版本的锚点清洗进度。
   *
   * processed_sections 按当前 revision 的 ref_anchor 去重统计；这样清洗中的
   * 新写入会立即反映出来，同时不会把历史版本的锚点混入当前进度。
   */
  async getCleanProgress(standardId) {
    const AppStandard = this._appStandard();
    const standard = await AppStandard.findByPk(standardId, {
      attributes: [
        'anchor_build_status',
        'current_revision_id',
        'last_anchor_build_at',
        'last_anchor_build_error',
      ],
      raw: true,
    });

    if (!standard) return null;

    const progress = {
      anchor_build_status: standard.anchor_build_status,
      total_sections: 0,
      processed_sections: 0,
      anchor_counts: {
        valid: 0,
        suspected: 0,
        gap: 0,
        invalid: 0,
      },
      last_anchor_build_at: standard.last_anchor_build_at,
      last_anchor_build_error: standard.last_anchor_build_error,
    };

    const revisionId = standard.current_revision_id;
    if (!revisionId) return progress;

    const DocOutline = this.db.getModel('document_outline');
    const RefAnchor = this._refAnchor();
    const refWhere = {
      standard_id: standardId,
      source_revision_id: revisionId,
    };

    const [totalSections, processedSections, groupedCounts] = await Promise.all([
      DocOutline.count({ where: { revision_id: revisionId } }),
      RefAnchor.count({
        where: refWhere,
        distinct: true,
        col: 'source_outline_id',
      }),
      RefAnchor.findAll({
        where: refWhere,
        attributes: [
          'status',
          [this.db.sequelize.fn('COUNT', this.db.sequelize.col('id')), 'count'],
        ],
        group: ['status'],
        raw: true,
      }),
    ]);

    progress.total_sections = Number(totalSections) || 0;
    progress.processed_sections = Number(processedSections) || 0;
    for (const row of groupedCounts) {
      if (Object.prototype.hasOwnProperty.call(progress.anchor_counts, row.status)) {
        progress.anchor_counts[row.status] = Number(row.count) || 0;
      }
    }

    return progress;
  }

  /**
   * 按标准编号/名称查找标准
   *
   * 企业维度为分类标签，查询不按 enterprise_id 过滤。
   *
   * R17-1：编号匹配改为归一化模糊匹配（先 LIKE 精确，再内存归一化兜底）。
   *   根因：库内标准编号形态不统一（`QC-T 413` / `QC T 636-2000` / `QC/T 413-2002`），
   *   锚点原文常用斜杠+年份（如 `QC/T 413-2002`），直接 LIKE 无法命中连字符形态。
   *   归一化 = 去掉全部非字母数字 + 大写 → `QCT4132002` vs `QCT413` 交给边界受控的前缀匹配。
   */
  async findStandards({ standard_code, standard_name }) {
    const AppStandard = this._appStandard();

    const where = { is_active: 1 };
    let needNormFallback = false;

    if (standard_code) {
      // 先按原始形态 LIKE（快路径，命中即返回）
      where.standard_code = { [Op.like]: `%${standard_code}%` };
    }

    if (standard_name) {
      where.standard_name = { [Op.like]: `%${standard_name}%` };
    }

    if (!standard_code && !standard_name) {
      throw new Error('At least one of standard_code or standard_name is required');
    }

    let standards = await AppStandard.findAll({ where, raw: true });

    // 归一化兜底：编号查询在原始 LIKE 无命中时，用边界受控的归一化编号匹配
    // （斜杠 / 连字符 - 空格 年份差异，如 QC/T 413-2002 vs QC-T 413）
    if (standard_code && standards.length === 0) {
      const normQuery = this._normalizeCode(standard_code);
      if (normQuery) {
        const all = await AppStandard.findAll({ where: { is_active: 1 }, raw: true });
        standards = all.filter(s => {
          const normCode = this._normalizeCode(s.standard_code);
          if (!normCode) return false;
          // 复用年份边界规则，避免 GBT2828 误配 GBT28281。
          return this._codeMatches(normCode, normQuery);
        });
      }
    }

    return standards;
  }

  /**
   * 获取标准的引用记录列表
   */
  async listRefAnchors(standardId, options = {}) {
    const RefAnchor = this._refAnchor();
    const where = { standard_id: standardId };

    if (options.status) {
      where.status = options.status;
    }

    if (options.ref_type) {
      where.ref_type = options.ref_type;
    }

    const limit = options.limit || 100;
    const offset = options.offset || 0;

    const anchors = await RefAnchor.findAll({
      where,
      order: [['source_revision_id', 'ASC'], ['source_outline_id', 'ASC'], ['occurrence_index', 'ASC']],
      limit,
      offset,
      raw: true,
    });

    // R9-3: 批量补 target_document_title + target_outline_title
    return await this._enrichAnchorTargets(anchors);
  }

  /**
   * 获取引用指定标准的反向引用记录。
   *
   * 反向引用按目标文档查询，不受目标章节是否为空影响；
   * invalid 记录不计入影响面分析。
   */
  async listReferencedBy(standardId) {
    const AppStandard = this._appStandard();
    const target = await AppStandard.findOne({
      where: { id: standardId },
      attributes: ['id', 'document_id', 'standard_code', 'standard_name'],
      raw: true,
    });

    if (!target) return null;

    const rows = await this.db.query(`
      SELECT
        a.id AS anchor_id,
        a.standard_id AS source_standard_id,
        s.standard_code AS source_standard_code,
        s.standard_name AS source_standard_name,
        a.source_text,
        a.status,
        a.ref_type,
        a.source_revision_id,
        a.source_outline_id,
        a.occurrence_index
      FROM app_standard_ref_anchor a
      JOIN app_standard s ON s.id = a.standard_id
      WHERE a.target_document_id = ?
        AND a.status <> ?
      ORDER BY
        s.standard_code ASC,
        s.standard_name ASC,
        a.source_revision_id ASC,
        a.source_outline_id ASC,
        a.occurrence_index ASC,
        a.id ASC
    `, [target.document_id, REF_STATUS.INVALID]);

    const outlineIds = [...new Set(rows.map(row => row.source_outline_id).filter(Boolean))];
    const DocOutline = this.db.getModel('document_outline');
    const outlines = outlineIds.length > 0
      ? await DocOutline.findAll({
          where: { id: outlineIds },
          attributes: ['id', 'title'],
          raw: true,
        })
      : [];
    const outlineTitleMap = {};
    for (const outline of outlines) {
      outlineTitleMap[outline.id] = outline.title;
    }

    const groups = [];
    const groupsByStandardId = new Map();
    for (const row of rows) {
      let group = groupsByStandardId.get(row.source_standard_id);
      if (!group) {
        group = {
          standard_id: row.source_standard_id,
          standard_code: row.source_standard_code,
          standard_name: row.source_standard_name,
          refs: [],
        };
        groupsByStandardId.set(row.source_standard_id, group);
        groups.push(group);
      }

      group.refs.push({
        anchor_id: row.anchor_id,
        source_text: row.source_text,
        outline_title: row.source_outline_id ? (outlineTitleMap[row.source_outline_id] || null) : null,
        status: row.status,
        ref_type: row.ref_type,
        source_revision_id: row.source_revision_id,
        source_outline_id: row.source_outline_id,
      });
    }

    return {
      target: {
        standard_id: target.id,
        standard_code: target.standard_code,
        standard_name: target.standard_name,
      },
      total: rows.length,
      groups,
    };
  }

  /**
   * R9-3: 为锚点列表补全目标文档标题和目标章节标题
   */
  async _enrichAnchorTargets(anchors) {
    if (!anchors || anchors.length === 0) return anchors;

    const Document = this.db.getModel('document');
    const DocOutline = this.db.getModel('document_outline');

    // 收集所有非空 target_document_id / target_outline_id
    const docIds = [...new Set(anchors.map(a => a.target_document_id).filter(Boolean))];
    const outlineIds = [...new Set(anchors.map(a => a.target_outline_id).filter(Boolean))];

    const [docs, outlines] = await Promise.all([
      docIds.length > 0
        ? Document.findAll({ where: { id: docIds }, attributes: ['id', 'title'], raw: true })
        : [],
      outlineIds.length > 0
        ? DocOutline.findAll({ where: { id: outlineIds }, attributes: ['id', 'title'], raw: true })
        : [],
    ]);

    const docTitleMap = {};
    for (const d of docs) docTitleMap[d.id] = d.title;

    const outlineTitleMap = {};
    for (const o of outlines) outlineTitleMap[o.id] = o.title;

    return anchors.map(a => ({
      ...a,
      target_document_title: a.target_document_id ? (docTitleMap[a.target_document_id] || null) : null,
      target_outline_title: a.target_outline_id ? (outlineTitleMap[a.target_outline_id] || null) : null,
    }));
  }

  /**
   * 获取 gap 列表（待回填的引用缺口）
   */
  async listGaps(standardId, options = {}) {
    return await this.listRefAnchors(standardId, {
      ...options,
      status: REF_STATUS.GAP,
    });
  }

  /**
   * 聚合全部活跃标准的 gap 引用，按被引用标准编号分组。
   *
   * 未能提取标准编号的记录按 source_text 前 50 个字符分组，并保留
   * “未识别编号”前缀，避免不同引用片段在展示层无法区分。
   */
  async aggregateGaps() {
    const enterprisePrefixes = await this._loadEnterprisePrefixes();
    const rows = await this.db.query(`
      SELECT
        a.source_text,
        a.standard_id,
        s.standard_code,
        s.standard_name
      FROM app_standard_ref_anchor a
      INNER JOIN app_standard s ON s.id = a.standard_id
      WHERE a.status = ? AND s.is_active = 1
    `, [REF_STATUS.GAP]);

    const groups = new Map();

    for (const row of rows) {
      const sourceText = typeof row.source_text === 'string' ? row.source_text : '';
      const extractedCodes = this._extractStandardCodes(sourceText, enterprisePrefixes)
        .map(code => this._normalizeCode(code))
        .filter(Boolean);
      const normalizedCodes = [...new Set(extractedCodes)];

      const groupEntries = normalizedCodes.length > 0
        ? normalizedCodes.map(code => ({ key: code, code }))
        : [{
          key: `unrecognized:${sourceText.slice(0, 50)}`,
          code: sourceText ? `未识别编号：${sourceText.slice(0, 50)}` : '未识别编号',
        }];

      for (const { key, code } of groupEntries) {
        let group = groups.get(key);
        if (!group) {
          group = {
            code,
            total: 0,
            referenced_by: new Map(),
          };
          groups.set(key, group);
        }

        group.total += 1;
        const sourceKey = row.standard_id;
        let source = group.referenced_by.get(sourceKey);
        if (!source) {
          source = {
            standard_id: row.standard_id,
            standard_code: row.standard_code,
            standard_name: row.standard_name,
            count: 0,
          };
          group.referenced_by.set(sourceKey, source);
        }
        source.count += 1;
      }
    }

    return [...groups.values()]
      .map(group => ({
        code: group.code,
        total: group.total,
        referenced_by: [...group.referenced_by.values()]
          .sort((a, b) => b.count - a.count || String(a.standard_code).localeCompare(String(b.standard_code))),
      }))
      .sort((a, b) => b.total - a.total || a.code.localeCompare(b.code));
  }

  /**
   * P0-2 / R2-5: 获取标准文档所有章节 + 锚点覆盖
   *
   * 返回文档的全部 outline（按 seq 排序），每个 outline 附：
   *  - outline_id, revision_id, seq, title, description, original_text, text_hash
   *  - anchored_text: 若存在锚点副本，返回带锚点的文本；否则为 original_text
   *  - anchor_count: 该章节中锚点数量（0 = 无锚点副本）
   *  - anchors: Array<{ anchor_id, source_text, target_outline_id }>
   *  - has_anchored: boolean（等同于 anchor_count > 0）
   *
   * @param {string} standardId
   * @returns {Promise<Array>}
   */
  /**
   * 取标准正文里可渲染的图片：markdown 相对路径 -> 附件访问 URL。
   *
   * 为什么需要这个端点（不是锦上添花，是缺了就图片全破）：
   *   副本正文里的图是 OCR 产物的相对路径（`imgs/xxx.jpg`、`images/xxx.jpg`），
   *   浏览器会把它们当 SPA 路由下的相对地址去请求（404）；而附件 `access_level=private`，
   *   `/api/attachments/:id/content` 要 Bearer 头，`<img>` 又带不上。唯一可用通路是
   *   `/attach/t/<token>/<attachment_id>`，token 由核心 AttachmentService 按
   *   (source_tag, source_id) 签发 —— 与知识库查看器 `preview_url` 完全同一条通路。
   *
   * 版本对齐：图片必须跟“锚点所依据的那一版”一致（`standard.current_revision_id`
   * 缺失时才回退文档最新版），否则会拿旧版图去配新正文。
   *
   * @returns {Promise<null|{forbidden:boolean, images:Array}>} null=标准不存在
   */
  async getStandardImages(standardId, userId) {
    const AppStandard = this._appStandard();
    const standard = await AppStandard.findByPk(standardId, {
      attributes: ['id', 'document_id', 'current_revision_id'],
      raw: true,
    });
    if (!standard || !standard.document_id) {
      return standard ? { forbidden: false, images: [] } : null;
    }

    if (userId && !(await this.docAccessService.canRead(standard.document_id, userId))) {
      return { forbidden: true, images: [] };
    }

    let revisionId = standard.current_revision_id;
    if (!revisionId) {
      const Document = this.db.getModel('document');
      const doc = await Document.findByPk(standard.document_id, {
        attributes: ['id', 'current_revision_id'],
        raw: true,
      });
      revisionId = doc ? doc.current_revision_id : null;
    }

    // revision_id 为 NULL 的旧数据（无版本）不能丢掉，所以只在拿到版本时做限定
    const params = [standard.document_id];
    let revisionFilter = '';
    if (revisionId) {
      revisionFilter = 'AND (r.revision_id = ? OR r.revision_id IS NULL)';
      params.push(revisionId);
    }

    const rows = await this.db.query(
      `SELECT i.filename, i.markdown_path, i.attachment_id, i.media_type, i.sort_order,
              i.alt_text, i.referenced_in_markdown,
              a.access_level, a.source_tag, a.source_id, a.file_size
         FROM doc_ocr_images i
         JOIN doc_ocr_results r ON r.id = i.ocr_result_id
         JOIN attachments a ON a.id = i.attachment_id
        WHERE r.document_id = ?
          ${revisionFilter}
        ORDER BY i.sort_order, i.id`,
      params,
    );

    // 同一文档的图共用一个 token（按 source 签发），所以整页只调一次，不要每张图一次
    let tokenResult = null;
    let tokenTried = false;
    const images = [];
    for (const row of rows) {
      let url = null;
      if (row.access_level === 'public') {
        url = `/attach/public/${row.attachment_id}`;
      } else if (userId) {
        if (!tokenTried) {
          tokenTried = true;
          try {
            tokenResult = await this.attachmentService.generateToken(row.source_tag, row.source_id, userId);
          } catch (err) {
            logger.warn(`[standard-mgr] 图片 token 签发失败（${row.source_tag}:${row.source_id}）: ${err.message}`);
          }
        }
        if (tokenResult?.token) url = `/attach/t/${tokenResult.token}/${row.attachment_id}`;
      }

      images.push({
        filename: row.filename,
        markdown_path: row.markdown_path,
        attachment_id: row.attachment_id,
        media_type: row.media_type,
        alt_text: row.alt_text,
        file_size: row.file_size,
        sort_order: row.sort_order,
        referenced_in_markdown: row.referenced_in_markdown,
        url,
      });
    }

    return { forbidden: false, images };
  }

  async listAnchoredSections(standardId) {
    const AppStandard = this._appStandard();
    const AnchoredSection = this._anchoredSection();
    const DocOutline = this.db.getModel('document_outline');
    const Document = this.db.getModel('document');

    // 1. 获取标准 → 版本（优先标准纳管的 current_revision_id，R17-3 一文档多版本）
    const standard = await AppStandard.findByPk(standardId, {
      attributes: ['id', 'document_id', 'current_revision_id'],
      raw: true,
    });
    if (!standard || !standard.document_id) return [];

    // R17-3: 标准可能纳管了文档的某个历史版本（如 2018），
    // 锚点/副本都基于标准的 current_revision_id 提取；
    // 文档的 current_revision_id 只是平台最新版，二者不同（一文档多版本）。
    let revisionId = standard.current_revision_id;
    if (!revisionId) {
      const doc = await Document.findByPk(standard.document_id, {
        attributes: ['id', 'current_revision_id'],
        raw: true,
      });
      revisionId = doc ? doc.current_revision_id : null;
    }
    if (!revisionId) return [];

    // 2. 获取该 revision 的全部 outline，按 seq 排序
    const allOutlines = await DocOutline.findAll({
      where: { revision_id: revisionId },
      attributes: ['id', 'revision_id', 'title', 'description', 'seq', 'original_text', 'text_hash'],
      order: [['seq', 'ASC']],
      raw: true,
    });

    // 3. 获取已存在的 anchored_section 记录
    const anchoredRows = await AnchoredSection.findAll({
      where: { standard_id: standardId },
      attributes: ['outline_id', 'anchored_text', 'anchor_count'],
      raw: true,
    });
    const anchoredMap = {};
    for (const row of anchoredRows) anchoredMap[row.outline_id] = row;

    // 4. 组装返回：所有 outline + 锚点覆盖
    return allOutlines.map(outline => {
      const anchored = anchoredMap[outline.id];
      return {
        outline_id: outline.id,
        revision_id: outline.revision_id,
        seq: outline.seq || 0,
        title: outline.title || '',
        description: outline.description || '',
        original_text: outline.original_text || '',
        text_hash: outline.text_hash || '',
        anchor_count: anchored ? anchored.anchor_count : 0,
        has_anchored: anchored ? anchored.anchor_count > 0 : false,
        anchored_text: anchored ? anchored.anchored_text : outline.original_text,
      };
    });
  }

  // ============================================================
  // P1-3: runGapBackfill — gap 回填最小闭环
  //
  // R2-2（重写匹配）：用标准编号（standard_code）做归一化比较，而非文档标题。
  //   候选键 = 新纳管/新清洗标准的 standard_code；
  //   gap 侧从 source_text 提取编号（确定性正则），双侧归一化后比较。
  //   N2 根因：短文本"按GB/T2828…"不可能包含长标题"GB/T 2828-2012 计数抽样…"
  //
  // R2-3（修正触发②语义）：
  //   clean_done：A 洗完 → 其他标准里引用 A 的 gap 被补齐（链式回填），而非填 A 自己。
  //
  // R2-3（retry 纪律）：skip 路径统一更新 retry_count+1 与 last_retry_at。
  //
  // 三个触发点：
  // ① 纳管完成（createStandard 成功后）—— candidate = 新纳管标准的 standard_code
  // ② 清洗完成（build-status=done 后）—— candidate = 刚洗完标准的 code/name
  // ③ 新 revision 入库（按发布日期规则重指动态引用）
  //
  // 日期规则（README 决议 3）：
  //   target(B) = max{B版本 | B版本.publish_date ≤ A.publish_date}
  // ============================================================

  /**
   * R3-2/R4-1: 从 source_text 中提取标准编号（确定性正则，双通道）
   *
   * 通道 1：已知标准化组织前缀（GB|QC|ISO|JB|YC|TW[/:]?T?数字序列）
   *   - R4-1 补充 QJL/QJLY（Q/JL、Q/JLY 企业标准，注意是 QJL 不是 QJ）、
   *     FMVSS/ECE（国际法规）、SAE/ASTM/DIN/JIS（国际标准）
   *     ——此前企业标准系引用全部提取失败导致 gap 永不回填
   *   - 模式中 `[A-Z]?` 支持"前缀后直接连字母再数字"的连写形态
   *     （如 QJLJ160003、QJLYJ7111029），不影响 GB/T、QC/T 等原有形态
   * 通道 2：通用形态兜底——大写前缀(1-6 字母) + 可选 [/或-]分段 + 数字主体(≥2 位)
   *   - 覆盖 Q/JL J160003（斜杠在 Q 与 JL 之间，连续前缀 QJL 匹配不上）、
   *     Q/JLYJ7210640（连写）、ECE R21.01 等白名单外形态
   *   - 数字要求 ≥2 位，避免把 "E2 条款"、"附录表A.1" 等非编号误提取
   * 示例：GB/T 19001, QC/T 636, ISO 9001, GBT2828, JB/T 12345, Q/JL J160003,
   *       QJLJ160003, Q/JLYJ7210640, FMVSS 118, ECE R21.01
   * 年份后缀（-2000, .1-2012）由正则末尾 `[\d.\-]*` 覆盖。
   */
  /**
   * 加载全部活跃企业的编号前缀（懒加载 + 缓存）
   * 结构：[{ enterprise_id, enterprise_name, prefix }]
   * 企业变更（create/update/停用）时由调用方清空 _enterprisePrefixCache。
   */
  async _loadEnterprisePrefixes() {
    if (this._enterprisePrefixCache) return this._enterprisePrefixCache;
    const Enterprise = this._enterprise();
    const rows = await Enterprise.findAll({
      where: { is_active: true },
      attributes: ['id', 'name', 'code_prefixes'],
      raw: true,
    });
    const prefixes = [];
    for (const row of rows) {
      if (!row.code_prefixes) continue;
      for (const p of String(row.code_prefixes).split(',')) {
        const trimmed = p.trim();
        if (trimmed) {
          prefixes.push({ enterprise_id: row.id, enterprise_name: row.name, prefix: trimmed });
        }
      }
    }
    this._enterprisePrefixCache = prefixes;
    return prefixes;
  }

  /**
   * 从 source_text 中提取标准编号（确定性正则，双通道）
   *
   * 通道 1：已知标准化组织前缀 + 动态企业前缀
   *   - 企业前缀来自 app_enterprise.code_prefixes（如 Q-JL、Q-JLY、Q/JL、Q/JLY），
   *     支持连字符/斜杠形态，随企业花名册动态扩展
   *   - 原 QJLY/QJL 硬编码保留作为兜底（企业花名册未配置前缀时仍可用）
   * 通道 2：通用形态兜底——大写前缀(1-6 字母) + 可选 [/或-]分段 + 数字主体(≥2 位)
   *
   * @param {string} text
   * @param {Array<{prefix: string}>} [enterprisePrefixes] 企业编号前缀（来自 _loadEnterprisePrefixes）
   */
  _extractStandardCodes(text, enterprisePrefixes = []) {
    if (!text) return [];
    const codes = [];
    // 通道 1：标准化组织前缀 + 动态企业前缀（含连字符/斜杠形态）
    const orgPrefix = '(?:GB|QC|ISO|JB|YC|TW|DB|CB|JT|JTJ|SY|SH|HG|NB|DL|SD|YD|QJLY|QJL|FMVSS|ECE|SAE|ASTM|DIN|JIS)';
    // [/:]? 后接可选空格、可选单字母（连写形态）、可选 T，再接数字主体与可选版本/年份后缀
    const re1 = new RegExp(`${orgPrefix}[/:]?\\s*[A-Z]?\\s*T?\\s*\\d+[\\d.\\-]*`, 'gi');
    let m;
    while ((m = re1.exec(text)) !== null) {
      codes.push(m[0]);
    }
    // 企业前缀单独处理：按长度降序（短前缀不抢长前缀），边界断言防子串误匹配
    const sortedEnt = [...enterprisePrefixes].sort((a, b) => b.prefix.length - a.prefix.length);
    for (const ep of sortedEnt) {
      const esc = ep.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`${esc}(?=$|[\\s/\-]|\\d)[\\s/\-]*[A-Z]?\\s*T?\\s*\\d+[\\d.\\-]*`, 'gi');
      while ((m = re.exec(text)) !== null) {
        if (!codes.includes(m[0])) codes.push(m[0]);
      }
    }
    // 通道 2：通用形态兜底（去重合并）
    const re2 = /[A-Z]{1,6}(?:[/-][A-Z]{1,4})?\s*[A-Z]?\d{2,}(?:[.\-]\d+)*[A-Z]?(?:[-–]\d{4})?/g;
    while ((m = re2.exec(text)) !== null) {
      if (!codes.includes(m[0])) codes.push(m[0]);
    }
    return codes;
  }

  /**
   * R3-2: 归一化标准编号——剔除全部非字母数字字符，大写
   *
   * N1 根因：旧实现保留 `/` 和 `-`，导致 QCT636-2000 ≠ QC/T636。
   * 新实现：strip ALL non-alphanumeric → QCT6362000 vs QCT636 → 年份尾缀前缀命中。
   */
  _normalizeCode(code) {
    if (!code) return '';
    return code.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  }

  /**
   * R3-2: 双向前缀匹配——仅当前缀后的尾巴符合年份边界时命中
   *
   * 覆盖真实数据最常见形态（参数已归一化）：
   * - QCT6362000 vs QCT636 → 命中 ✅（较长串尾巴为 4 位年份）
   * - GBT2828 vs GBT28281 → 不命中 ❌（尾巴只有序号数字 1）
   * - GB1234 vs GB12345 → 不命中 ❌（尾巴只有数字 5，不是年份）
   *
   * 归一化后年份与序号数字无法完全区分，这里以尾巴至少 4 位纯数字作年份启发式，
   * 因而无法消除所有编号本身的固有歧义。
   *
   * @param {string} candidate - 候选标准编号（已归一化）
   * @param {string} extracted - gap 中提取的编号（已归一化）
   * @returns {boolean}
   */
  _codeMatches(candidate, extracted) {
    if (!candidate || !extracted) return false;
    if (candidate === extracted) return true;

    const hasYearSuffix = (shorter, longer) =>
      longer.startsWith(shorter) && /^\d{4,}$/.test(longer.slice(shorter.length));

    return candidate.length < extracted.length
      ? hasYearSuffix(candidate, extracted)
      : hasYearSuffix(extracted, candidate);
  }

  /**
   * 执行 gap 回填
   *
   * @param {object} params
   * @param {string} params.trigger - 触发来源：'onboard' | 'clean_done' | 'new_revision'
   * @param {string} [params.document_id] - 新入库文档 ID（onboard / new_revision 触发时传入）
   * @param {string} [params.standard_id] - 标准 ID（onboard / clean_done 触发时传入）
   * @returns {Promise<{filled: number, skipped: number, errors: number, details: Array}>}
   */
  async runGapBackfill({ trigger, document_id, standard_id } = {}) {
    const startTime = Date.now();
    const details = [];
    let filled = 0;
    let skipped = 0;
    let errors = 0;

    try {
      const RefAnchor = this._refAnchor();
      const Document = this.db.getModel('document');
      const AppStandard = this._appStandard();
      // 企业编号前缀（动态，用于 gap 文本提取通道 1 白名单）
      const enterprisePrefixes = await this._loadEnterprisePrefixes();

      let candidateCodes = [];    // 归一化后的标准编号
      let candidateNames = [];    // 标准名称（用于 clean_done 辅助匹配）
      let targetStandards = [];   // 要检查 gap 的目标标准列表
      let candidateStandard = null;

      if ((trigger === 'onboard' || trigger === 'new_revision') && standard_id) {
        // R2-2: 触发①/③——用新纳管标准的 standard_code
        candidateStandard = await this.getStandard(standard_id);
        if (!candidateStandard) {
          logger.warn(`[standard-mgr][backfill] Standard not found: ${standard_id}`);
          return { filled: 0, skipped: 0, errors: 0, details: [] };
        }
        const normCode = this._normalizeCode(candidateStandard.standard_code);
        if (normCode) candidateCodes.push(normCode);
        if (candidateStandard.standard_name) candidateNames.push(candidateStandard.standard_name);

        // R2-2: 同时获取 document 信息（用于写回时的 target）
        // 遍历其他活跃标准（排除自身，onboard 场景自身还没 gap）
        targetStandards = await AppStandard.findAll({
          where: { is_active: true },
          raw: true,
        });
        if (trigger === 'onboard') {
          // 纳管场景：排除刚纳管的自身
          targetStandards = targetStandards.filter(s => s.id !== standard_id);
        }
      } else if (trigger === 'clean_done' && standard_id) {
        // R2-3: 触发②——A 洗完 → 其他标准里引用 A 的 gap 被补齐（链式回填）
        candidateStandard = await this.getStandard(standard_id);
        if (!candidateStandard) {
          logger.warn(`[standard-mgr][backfill] Standard not found: ${standard_id}`);
          return { filled: 0, skipped: 0, errors: 0, details: [] };
        }
        const normCode = this._normalizeCode(candidateStandard.standard_code);
        if (normCode) candidateCodes.push(normCode);
        if (candidateStandard.standard_name) candidateNames.push(candidateStandard.standard_name);

        // R2-3: 排除自身，目标标准 = 其他活跃标准
        targetStandards = await AppStandard.findAll({
          where: { is_active: true },
          raw: true,
        });
        targetStandards = targetStandards.filter(s => s.id !== standard_id);
      } else if ((trigger === 'onboard' || trigger === 'new_revision') && document_id && !standard_id) {
        // 兼容旧调用：仅有 document_id 没 standard_id
        // 尝试从 app_standard 反查 standard_code
        const onboardedStandard = await AppStandard.findOne({
          where: { document_id },
          raw: true,
        });
        if (onboardedStandard) {
          const normCode = this._normalizeCode(onboardedStandard.standard_code);
          if (normCode) candidateCodes.push(normCode);
          if (onboardedStandard.standard_name) candidateNames.push(onboardedStandard.standard_name);
        }
        targetStandards = await AppStandard.findAll({
          where: { is_active: true },
          raw: true,
        });
        if (onboardedStandard) {
          targetStandards = targetStandards.filter(s => s.id !== onboardedStandard.id);
        }
      }

      if (targetStandards.length === 0) {
        logger.info(`[standard-mgr][backfill] No target standards for trigger=${trigger}`);
        return { filled: 0, skipped: 0, errors: 0, details: [] };
      }

      // ── 2. 获取候选标准对应的文档信息（用于写回 target） ──
      let candidateDoc = null;
      if (candidateStandard?.document_id) {
        candidateDoc = await Document.findByPk(candidateStandard.document_id, {
          attributes: ['id', 'current_revision_id'],
          raw: true,
        });
      } else if (document_id) {
        candidateDoc = await Document.findByPk(document_id, {
          attributes: ['id', 'current_revision_id'],
          raw: true,
        });
      }

      // ── 3. 遍历目标标准，查找 gap 记录 ──
      for (const standard of targetStandards) {
        const gaps = await this.listGaps(standard.id);
        if (gaps.length === 0) continue;

        for (const gap of gaps) {
          try {
            // R3-2: 从 gap.source_text 提取标准编号并归一化（通道 1 含动态企业前缀）
            const gapCodes = this._extractStandardCodes(gap.source_text, enterprisePrefixes);
            const gapCodesNorm = gapCodes.map(c => this._normalizeCode(c));

            // R3-2: 年份边界受控的双向前缀匹配（代替 R2-2 的全等比较）
            // 覆盖 QC/T 636-2000 vs QC/T 636（年份省略 + 空格/斜杠变异）
            const matched = gapCodesNorm.some(gc =>
              candidateCodes.some(cc => this._codeMatches(cc, gc))
            );

            // 辅助检查：按名称模糊匹配（编号匹配失败时）
            const sourceTextLower = (gap.source_text || '').toLowerCase();
            const nameMatched = !matched && candidateNames.some(n =>
              n && sourceTextLower.includes(n.toLowerCase())
            );

            if (!matched && !nameMatched) {
              // R2-3: skip 路径统一更新 retry
              skipped++;
              await this._updateGapRetry(gap);
              details.push({ gap_id: gap.id, result: 'skipped', reason: 'code/name not matched' });
              continue;
            }

            // ── 4. 查找目标文档 ──
            if (!candidateDoc || !candidateDoc.current_revision_id) {
              skipped++;
              await this._updateGapRetry(gap);
              details.push({
                gap_id: gap.id,
                result: 'skipped',
                reason: 'Candidate document has no current_revision_id',
              });
              continue;
            }

            // ── 5. 日期规则校验（回填策略：被引用文档最新版发布时间必须早于引用文档） ──
            // 依据：X-2024 只能引用 A-2021，不能引用 A-2026（A-2026 比 X-2024 新，X 发布时它还不存在）。
            // 仅当双方都有 publish_date 时校验；缺发布日期不阻断回填（保守兼容旧数据）。
            const DocumentRevision = this.db.getModel('document_revision');
            const sourceRevision = standard.current_revision_id
              ? await DocumentRevision.findByPk(standard.current_revision_id, {
                  attributes: ['publish_date'],
                  raw: true,
                })
              : null;
            const newRevision = await DocumentRevision.findByPk(candidateDoc.current_revision_id, {
              attributes: ['publish_date'],
              raw: true,
            });
            const aDate = sourceRevision ? sourceRevision.publish_date : null;
            const bDate = newRevision ? newRevision.publish_date : null;

            if (aDate && bDate && bDate > aDate) {
              skipped++;
              await this._updateGapRetry(gap);
              details.push({
                gap_id: gap.id,
                result: 'skipped',
                reason: `B.publish_date(${bDate}) > A.publish_date(${aDate})`,
              });
              continue;
            }

            // ── 6. 写回 suspected 记录（仅定位到文档，待人工确认章节） ──
            await this.writeAnchorResult({
              standard_id: standard.id,
              source_revision_id: gap.source_revision_id,
              source_outline_id: gap.source_outline_id,
              occurrence_index: gap.occurrence_index,
              source_text: gap.source_text,
              context_text: gap.context_text,
              ref_type: gap.ref_type,
              status: REF_STATUS.SUSPECTED,
              source: REF_SOURCE.AUTO_BACKFILL,
              target_document_id: candidateDoc.id,
              target_revision_id: candidateDoc.current_revision_id,
              target_outline_id: null,
              status_reason: `backfilled on ${trigger}（文档级匹配，待人工确认）`,
            });

            filled++;
            details.push({
              gap_id: gap.id,
              result: 'filled',
              target_document_id: candidateDoc.id,
            });
          } catch (gapErr) {
            errors++;
            logger.error(`[standard-mgr][backfill] Error processing gap ${gap.id}: ${gapErr.message}`);
            details.push({
              gap_id: gap.id,
              result: 'error',
              reason: gapErr.message,
            });
            await this._updateGapRetry(gap);
          }
        }

        // ── 3.5 已回填记录版本升级：候选文档出现更新版本时，升级 auto_backfill 记录 ──
        // 场景：X-2024 引用 A（未指明版本）→ 上传 A-2018 回填 gap → 再上传 A-2021 时，
        //       把 X 中已回填指向 A-2018 的记录升级为 A-2021（满足日期规则的前提下）。
        if (candidateDoc && candidateDoc.current_revision_id) {
          const backfilled = await RefAnchor.findAll({
            where: {
              standard_id: standard.id,
              source: REF_SOURCE.AUTO_BACKFILL,
              status: REF_STATUS.SUSPECTED,
              target_document_id: candidateDoc.id,
            },
            raw: true,
          });

          if (backfilled.length > 0) {
            const DocumentRevision = this.db.getModel('document_revision');
            const newRev = await DocumentRevision.findByPk(candidateDoc.current_revision_id, {
              attributes: ['publish_date'],
              raw: true,
            });
            const bDate = newRev ? newRev.publish_date : null;
            const srcRev = standard.current_revision_id
              ? await DocumentRevision.findByPk(standard.current_revision_id, {
                  attributes: ['publish_date'],
                  raw: true,
                })
              : null;
            const aDate = srcRev ? srcRev.publish_date : null;

            for (const rec of backfilled) {
              try {
                // 已指向候选最新版 → 无需升级
                if (rec.target_revision_id === candidateDoc.current_revision_id) continue;

                // 候选新版本必须晚于记录当前指向的版本（确实有更新版本）
                const oldRev = rec.target_revision_id
                  ? await DocumentRevision.findByPk(rec.target_revision_id, {
                      attributes: ['publish_date'],
                      raw: true,
                    })
                  : null;
                const oldDate = oldRev ? oldRev.publish_date : null;
                if (!bDate || !oldDate || bDate <= oldDate) continue;

                // 日期规则：被引用最新版必须早于引用文档（bDate <= aDate）
                if (aDate && bDate > aDate) {
                  skipped++;
                  details.push({
                    anchor_id: rec.id,
                    result: 'upgrade_skipped',
                    reason: `A.latest(${bDate}) > X(${aDate})`,
                  });
                  continue;
                }

                // 升级 target_revision_id 到候选最新版
                await RefAnchor.update(
                  {
                    target_revision_id: candidateDoc.current_revision_id,
                    status_reason: `backfill upgraded to latest revision on ${trigger}（文档级匹配，待人工确认）`,
                    updated_at: new Date(),
                  },
                  { where: { id: rec.id } },
                );
                filled++;
                details.push({
                  anchor_id: rec.id,
                  result: 'upgraded',
                  target_revision_id: candidateDoc.current_revision_id,
                });
              } catch (upErr) {
                errors++;
                logger.error(`[standard-mgr][backfill] Error upgrading anchor ${rec.id}: ${upErr.message}`);
                details.push({
                  anchor_id: rec.id,
                  result: 'error',
                  reason: upErr.message,
                });
              }
            }
          }
        }
      }
    } catch (err) {
      logger.error(`[standard-mgr][backfill] runGapBackfill failed: ${err.message}`);
      errors++;
    }

    const elapsed = Date.now() - startTime;
    logger.info(
      `[standard-mgr][backfill] Completed: filled=${filled} skipped=${skipped} errors=${errors} ` +
        `trigger=${trigger} elapsed=${elapsed}ms`,
    );

    return { filled, skipped, errors, details };
  }

  /**
   * R2-3: 更新 gap 记录的 retry 信息
   */
  async _updateGapRetry(gap) {
    try {
      const RefAnchor = this._refAnchor();
      await RefAnchor.update(
        {
          retry_count: (gap.retry_count || 0) + 1,
          last_retry_at: new Date(),
          updated_at: new Date(),
        },
        { where: { id: gap.id } },
      );
    } catch (_) { /* 静默 */ }
  }

  // ============================================================
  // R2-1: rebuildAnchoredSections — 服务端确定性派生带锚点副本
  //
  // 带锚点副本 = 原文 + 确定性插入锚点标记，这是字符串处理，不是 LLM 任务。
  // 让 LLM 转写原文既贵又会引入内容漂移，违反原文保真原则。
  // ============================================================

  // ── R3-1 归一化字符映射表 ──

  /**
   * 构建字符归一化映射表
   *
   * 归一化规则：
   * - 全角标点 → 半角（：→: 等）
   * - 折叠连续空白为单个空格
   * - 中文引号/破折号归一化
   *
   * @returns {{ normalized: string, origPos: number[] }}
   *   normalized: 归一化后的字符串
   *   origPos: normalized[i] → 原文中的字符位置
   */
  _buildCharNormMap(text) {
    // 全角→半角映射
    const FW_MAP = {
      '\u3000': ' ', '\uff1a': ':', '\uff0c': ',',
      '\uff08': '(', '\uff09': ')', '\u3001': ',',
      '\u3002': '.', '\uff0e': '.',
      '\u2018': "'", '\u2019': "'",
      '\u201c': '"', '\u201d': '"',
      '\uff0d': '-', '\u2013': '-', '\u2014': '-',
      '\uff0f': '/',
    };

    const isWhitespace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

    // ── R5-1：全量去空白（移除所有 \\s） + 全角→半角 ──
    // 不再分两个阶段；去除全部空白（包括 ASCII↔CJK 边界的空格）
    // tMap 保持归一化位置 → 原文坐标的映射
    const chars = [];
    const origPos = [];

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const m = FW_MAP[ch] !== undefined ? FW_MAP[ch] : ch;
      if (isWhitespace(m)) continue; // 跳过所有空白
      chars.push(m);
      origPos.push(i);
    }

    return { normalized: chars.join(''), origPos };
  }

  /**
   * 归一化模糊匹配：在原文（或已插入标记的 anchored text）中定位 source_text
   *
   * R3-1：用于解决全角冒号等 OCR 识别差异导致的精确匹配失败。
   *
   * @param {string} text - 原文（可能含已插入的锚点标记）
   * @param {string} search - 要搜索的源文本
   * @param {number} fromIndex - 原文坐标起始搜索位置
   * @returns {{ pos: number, end: number } | null}
   */
  _findFuzzy(text, search, fromIndex = 0) {
    const { normalized: textN, origPos: tMap } = this._buildCharNormMap(text);
    const { normalized: searchN } = this._buildCharNormMap(search);

    // fromIndex → 归一化坐标
    let nFrom = 0;
    for (let i = 0; i < tMap.length; i++) {
      if (tMap[i] >= fromIndex) { nFrom = i; break; }
    }

    const nPos = textN.indexOf(searchN, nFrom);
    if (nPos < 0) return null;

    const startOrig = tMap[nPos];
    // R5-2: end = 最后一个匹配字符的原文坐标 +1
    const endOrig = tMap[nPos + searchN.length - 1] + 1;

    return { pos: startOrig, end: endOrig };
  }

  /**
   * R9-5: 片段近似匹配 —— 当精确匹配和归一化模糊匹配都失败时的最后手段
   *
   * OCR 极少把一句话的每个字符都打坏。从 source_text 头部取滑动窗口，
   * 在归一化后的 anchored_text 中查找命中片段，映射回原文坐标。
   *
   * @param {string} text - 原文（可能含已插入的锚点标记）
   * @param {string} search - 要搜索的源文本
   * @param {number} fromIndex - 原文坐标起始搜索位置
   * @returns {{ pos: number, end: number } | null}
   */
  _findApproximate(text, search, fromIndex = 0) {
    if (!search || search.length < 4) return null;

    const { normalized: textN, origPos: tMap } = this._buildCharNormMap(text);

    // fromIndex → 归一化坐标
    let nFrom = 0;
    for (let i = 0; i < tMap.length; i++) {
      if (tMap[i] >= fromIndex) { nFrom = i; break; }
    }

    const maxWindow = Math.min(12, search.length);
    const { normalized: searchN } = this._buildCharNormMap(search);

    // 滑动窗口：从 maxWindow 递减到 4
    for (let w = maxWindow; w >= 4; w--) {
      const window = searchN.slice(0, w);
      if (window.length < w) continue; // 归一化后不足窗口长度

      // 先从 searchFrom 后搜索
      let nPos = textN.indexOf(window, nFrom);
      if (nPos >= 0) {
        const startOrig = tMap[nPos];
        const endOrig = tMap[nPos + window.length - 1] + 1;
        return { pos: startOrig, end: endOrig };
      }

      // 再从全文开头搜索
      nPos = textN.indexOf(window, 0);
      if (nPos >= 0) {
        const startOrig = tMap[nPos];
        const endOrig = tMap[nPos + window.length - 1] + 1;
        return { pos: startOrig, end: endOrig };
      }
    }

    return null;
  }

  // ── R3-1+R3-2 带锚点副本重建（唯一实现） ──

  /**
   * 为指定标准重建全部带锚点副本，在自己的事务中完成。
   *
   * R3-2：不再重复实现，委托 _rebuildAnchoredSectionsInTx 处理。
   * R3-4：miss 持久化（needs_review + last_anchor_build_error）。
   *
   * @param {string} standardId
   * @returns {Promise<{sections: number, anchors: number, misses: Array}>}
   */
  async rebuildAnchoredSections(standardId) {
    const AppStandard = this._appStandard();
    const standard = await AppStandard.findByPk(standardId, { raw: true });
    if (!standard) throw new Error(`Standard not found: ${standardId}`);

    const tx = await this.db.sequelize.transaction();
    try {
      const result = await this._rebuildAnchoredSectionsInTx(standardId, tx);
      await this._persistRebuildMisses(standardId, result.misses, tx);
      await tx.commit();
      return result;
    } catch (error) {
      await tx.rollback();
      throw error;
    }
  }

  /**
   * 进程内清洗作业登记表（standard_id 集合）。
   *
   * @returns {Set<string>}
   */
  _activeCleaningSet() {
    return activeCleaningJobs;
  }

  /**
   * 回收孤儿清洗：状态停在 processing 但本进程没有对应作业在跑。
   *
   * 清洗是进程内异步任务，服务重启/崩溃后没人会把状态推回 pending，
   * 标准会永久卡在 processing（前端进度条一直转，而 onboard watcher
   * 只捣 pending，不会重试）。
   *
   * 回收后置为 error 而不是 pending：清洗上游一坏就会“重试 → 又失败 →
   * 又被回收”打成热循环（实测每 2 分钟一轮 LLM 调用 + 新建 topic），
   * 停在 error 下用户可以从 UI 手动 Re-clean，不会无限背井重跑。
   *
   * 单进程假设：多副本部署时兄弟进程的作业会被误判为孤儿，届时需
   * 改成带心跳的时间判据或独立任务表。
   *
   * @returns {Promise<number>} 回收条数
   */
  async _reapOrphanCleaningStandards() {
    const AppStandard = this._appStandard();
    const active = this._activeCleaningSet();
    const stuck = await AppStandard.findAll({
      where: { anchor_build_status: ANCHOR_BUILD_STATUS.PROCESSING },
      attributes: ['id', 'standard_code'],
      raw: true,
    });

    let reaped = 0;
    for (const s of stuck) {
      if (active.has(s.id)) continue;
      const [affected] = await AppStandard.update(
        {
          anchor_build_status: ANCHOR_BUILD_STATUS.ERROR,
          last_anchor_build_error: '服务重启导致清洗中断，请手动重新清洗',
          updated_at: new Date(),
        },
        {
          where: {
            id: s.id,
            anchor_build_status: ANCHOR_BUILD_STATUS.PROCESSING,
          },
        },
      );
      if (!affected) continue;
      reaped++;
      logger.warn(
        `[standard-mgr] 回收中断的清洗: standard=${s.standard_code || s.id} processing -> error`
      );
    }
    return reaped;
  }

  /**
   * R14-2：原子锁 — 条件 UPDATE，只有 pending/error/done 才允许置 processing。
   * 避免 check-then-set 竞态导致同一标准被两个清洗会话同时处理。
   *
   * @returns {boolean} true 表示获取锁成功（已置 processing），false 表示已被占用
   */
  async tryLockForCleaning(standardId) {
    const AppStandard = this._appStandard();
    const [affected] = await AppStandard.update(
      {
        anchor_build_status: ANCHOR_BUILD_STATUS.PROCESSING,
        last_anchor_build_error: null,
        updated_at: new Date(),
      },
      {
        where: {
          id: standardId,
          anchor_build_status: {
            [Op.in]: [
              ANCHOR_BUILD_STATUS.PENDING,
              ANCHOR_BUILD_STATUS.ERROR,
              ANCHOR_BUILD_STATUS.DONE,
            ],
          },
        },
      },
    );
    return affected > 0;
  }

  // ============================================================
  // R17-1: runCleaningPipeline — 清洗流程单一编排点
  // ============================================================

  /**
   * 执行一次完整的锚点清洗生命周期（R17-1 收编）。
   *
   * 编排顺序（全部在本方法内完成，入口层只负责调用本方法）：
   *   1. 校验标准存在且已关联文档/版本
   *   2. 原子锁（tryLockForCleaning）——已被占用时直接返回 { accepted: false }
   *   3. 生成后台任务长期 token（防止工具回调 401）
   *   4. 异步执行清洗会话（_runCleaningAsync）：
   *      - 查找锚点清洗专家
   *      - 按章节 hash 计算增量清洗范围并清理对应 auto 记录（deleteAutoRefAnchors）
   *      - 创建 Topic
   *      - 构造开工消息（buildCleanMessage）
   *      - 驱动 agent（streamChat，带超时）
   *      - 成功 → updateAnchorBuildStatus('done')（内部连锁触发副本重建）
   *                 + 异步 runGapBackfill({ trigger: 'clean_done' })
   *      - 失败 → updateAnchorBuildStatus('error', msg)
   *
   * 所有入口（clean 端点、纳管自动清洗钩子）统一走本方法，
   * 禁止在 handler / 脚本中复制编排。
   *
   * @param {string} standardId
   * @param {object} opts
   * @param {object} opts.session - 触发者会话（用于生成长期 token）
   * @param {object} opts.chatService - ChatService 实例（由入口层注入）
   * @returns {Promise<{ accepted: boolean, reason?: string }>}
   *   accepted=false 表示该标准正在清洗中（调用方应返回 409）
   */
  async runCleaningPipeline(standardId, { session, chatService } = {}) {
    // 1. 校验标准
    const standard = await this.getStandard(standardId);
    if (!standard) {
      const err = new Error('Standard not found');
      err.status = 404;
      throw err;
    }

    const documentId = standard.document_id;
    const revisionId = standard.current_revision_id;
    if (!documentId || !revisionId) {
      const err = new Error('标准缺少关联的文档或版本信息');
      err.status = 400;
      throw err;
    }

    if (!chatService) {
      const err = new Error('ChatService 不可用');
      err.status = 500;
      throw err;
    }

    const userId = session?.id;
    if (!userId) {
      const err = new Error('未登录');
      err.status = 401;
      throw err;
    }

    // 2. 并发上限（唯一入口卡位）：清洗会话是多轮长流式任务，一次提交几十篇
    // 会把它们全排在 LLM 闸门后面，而超时计时从提交就走，导致“排队 ≠ 失败”
    // 被误判成超时。这里不启动，留在 pending 交给 onboard watcher 按上限放量。
    const cleanCap = (() => {
      const raw = parseInt(process.env.STANDARD_CLEAN_CONCURRENCY, 10);
      return Number.isFinite(raw) && raw > 0 ? raw : 2;
    })();
    if (activeCleaningJobs.size >= cleanCap) {
      // 标成 pending 等放量；error/done 直接排队的条目否则不会被 watcher 捣到
      await this._appStandard().update(
        {
          anchor_build_status: ANCHOR_BUILD_STATUS.PENDING,
          last_anchor_build_error: null,
          updated_at: new Date(),
        },
        {
          where: {
            id: standardId,
            anchor_build_status: {
              [Op.in]: [
                ANCHOR_BUILD_STATUS.PENDING,
                ANCHOR_BUILD_STATUS.ERROR,
                ANCHOR_BUILD_STATUS.DONE,
              ],
            },
          },
        },
      );
      logger.info(
        `[standard-mgr] 清洗排队（已达并发上限 ${cleanCap}）: standard=${standardId}`
      );
      return { accepted: true, deferred: true, reason: '清洗队列已满，已排队等待后台放量' };
    }

    // 2. 原子锁（R14-2）
    const locked = await this.tryLockForCleaning(standardId);
    if (!locked) {
      return { accepted: false, reason: '清洗正在进行中' };
    }

    // 3. 生成长期 token 替代用户短期 JWT，防止工具回调 401
    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      throw new Error('JWT_SECRET is not configured');
    }
    const taskToken = jwt.sign(
      { userId, role: session.roles?.[0] || 'user' },
      jwtSecret,
      { expiresIn: TASK_TOKEN_EXPIRY },
    );
    const taskSession = { ...session, accessToken: taskToken };

    // 4. 读取应用级 LLM 模型配置（未配置则为 null，走专家默认模型）
    let appModelId = null;
    try {
      const config = await this.getAppConfig();
      appModelId = config?.llm_model_id || null;
      if (appModelId) {
        logger.info(`[standard-mgr] 使用应用配置模型: ${appModelId} (standard=${standardId})`);
      }
    } catch (err) {
      logger.warn(`[standard-mgr] 读取应用配置失败，使用专家默认模型: ${err.message}`);
    }

    // 5. 异步执行清洗，不阻塞响应
    // 登记表用于识别“上一代进程遗留的 processing”（见 _reapOrphanCleaningStandards）
    const activeCleaning = this._activeCleaningSet();
    activeCleaning.add(standardId);
    this._runCleaningAsync({
      chatService,
      userId,
      session: taskSession,
      standardId,
      documentId,
      revisionId,
      modelId: appModelId,
      lastAnchorBuildAt: standard.last_anchor_build_at,
    }).catch(err => {
      logger.error(`[standard-mgr] runCleaningPipeline async error for ${standardId}: ${err.message}`);
    }).finally(() => {
      activeCleaning.delete(standardId);
    });

    return { accepted: true };
  }

  /**
   * 将标准切换到文档平台最新版本，并按需触发锚点清洗。
   *
   * 旧版本锚点按 source_revision_id 归属历史版本，因此这里只更新标准
   * 当前版本和构建状态，不删除任何已有锚点记录。
   *
   * @returns {Promise<{
   *   upgraded: boolean,
   *   from_revision_id: string|null,
   *   to_revision_id: string,
   *   cleaning_accepted: boolean
   * }>}
   */
  async upgradeToLatestRevision(standardId, { session, chatService } = {}) {
    const standard = await this.getStandard(standardId);
    if (!standard) {
      const err = new Error('Standard not found');
      err.status = 404;
      throw err;
    }

    const fromRevisionId = standard.current_revision_id;
    const toRevisionId = standard.document_current_revision_id;
    if (!toRevisionId || fromRevisionId === toRevisionId) {
      const err = new Error('无新版本');
      err.status = 400;
      throw err;
    }

    if (standard.anchor_build_status === ANCHOR_BUILD_STATUS.PROCESSING) {
      const err = new Error('标准正在清洗中，无法切换版本');
      err.status = 409;
      throw err;
    }

    const AppStandard = this._appStandard();
    const [affected] = await AppStandard.update(
      {
        current_revision_id: toRevisionId,
        anchor_build_status: ANCHOR_BUILD_STATUS.PENDING,
        last_anchor_build_error: null,
        updated_at: new Date(),
      },
      {
        where: {
          id: standardId,
          current_revision_id: fromRevisionId,
        },
      },
    );

    if (affected === 0) {
      const err = new Error('标准版本已发生变化，请刷新后重试');
      err.status = 409;
      throw err;
    }

    let cleaningAccepted = false;
    if (chatService) {
      const result = await this.runCleaningPipeline(standardId, {
        session,
        chatService,
      });
      cleaningAccepted = Boolean(result.accepted);
    }

    return {
      upgraded: true,
      from_revision_id: fromRevisionId,
      to_revision_id: toRevisionId,
      cleaning_accepted: cleaningAccepted,
    };
  }

  /**
   * 查找文档已完成处理、等待锚点清洗的纳管标准。
   *
   * @returns {Promise<Array>}
   */
  async findStandardsAwaitingDocument() {
    return await this.db.query(
      `SELECT
         s.id,
         s.document_id,
         s.current_revision_id,
         s.created_by,
         d.processing_status,
         d.processing_error_message
       FROM app_standard AS s
       INNER JOIN documents AS d ON d.id = s.document_id
       WHERE s.anchor_build_status = ?
         AND d.processing_status IN (?, ?)
       ORDER BY s.created_at ASC, s.id ASC`,
      [
        ANCHOR_BUILD_STATUS.PENDING,
        'ready',
        'error',
      ],
    );
  }

  /**
   * 解析后台锚点清洗使用的用户会话。
   *
   * @param {string|null} createdBy - 纳管标准的创建人
   * @returns {Promise<{id: string, roles: string[], isAdmin: boolean, isSystem?: boolean}>}
   */
  async _buildOnboardCleaningSession(createdBy) {
    const User = this.db.getModel('user');
    const UserRole = this.db.getModel('user_role');
    const Role = this.db.getModel('role');

    let user = null;
    if (createdBy) {
      user = await User.findOne({
        where: { id: createdBy },
        attributes: ['id', 'status'],
        raw: true,
      });
    }

    if (!user || user.status !== 'active') {
      logger.info(
        `[standard-mgr] 创建人不可用，使用系统账户，原触发人=${createdBy || 'unknown'}`
      );
      return getSystemUserSession(this.db);
    }

    const roleRecords = await UserRole.findAll({
      where: { user_id: user.id },
      include: [{
        model: Role,
        as: 'role',
        attributes: ['mark'],
      }],
      raw: true,
      nest: true,
    });
    const roles = roleRecords.map(record => record.role?.mark).filter(Boolean);

    return {
      id: user.id,
      roles,
      isAdmin: roles.includes('admin'),
    };
  }

  /**
   * 触发已纳管且文档处理完成的标准锚点清洗。
   *
   * @param {object} params
   * @param {object} params.chatService - ChatService 实例
   * @returns {Promise<{processed: number, cleaned: number, errored: number}>}
   */
  async triggerPendingOnboardedStandards({ chatService } = {}) {
    const summary = { processed: 0, cleaned: 0, errored: 0, reaped: 0 };
    summary.reaped = await this._reapOrphanCleaningStandards();
    const standards = await this.findStandardsAwaitingDocument();

    // 清洗并发封顶：一篇标准的清洗是几十轮长流式会话，全量入队会把闸门
    // 排成积压（与文档流水线同构的问题）。多出的下轮再捣。
    const cleanCap = (() => {
      const raw = parseInt(process.env.STANDARD_CLEAN_CONCURRENCY, 10);
      return Number.isFinite(raw) && raw > 0 ? raw : 2;
    })();
    let inFlight = this._activeCleaningSet().size;
    if (inFlight >= cleanCap) {
      return { ...summary, skipped_capacity: standards.length };
    }

    for (const standard of standards) {
      if (inFlight >= cleanCap) {
        summary.deferred = (summary.deferred || 0) + 1;
        continue;
      }
      summary.processed++;
      try {
        if (standard.processing_status === 'error') {
          const errorMessage = standard.processing_error_message || '未知文档处理错误';
          await this.updateAnchorBuildStatus(
            standard.id,
            ANCHOR_BUILD_STATUS.ERROR,
            `文档处理失败，无法构建锚点: ${errorMessage}`,
          );
          summary.errored++;
          logger.warn(
            `[standard-mgr] document processing failed for standard=${standard.id}: ${errorMessage}`
          );
          continue;
        }

        const session = await this._buildOnboardCleaningSession(standard.created_by);
        const pipeResult = await this.runCleaningPipeline(standard.id, {
          session,
          chatService,
        });
        if (pipeResult?.accepted) {
          summary.cleaned++;
          inFlight++;
        } else {
          logger.info(
            `[standard-mgr] onboard cleaning already in progress, ` +
            `standard=${standard.id}; accepted=false ignored`
          );
        }
      } catch (err) {
        logger.error(
          `[standard-mgr] onboard watcher failed for standard=${standard.id}: ${err.message}`
        );
      }
    }

    return summary;
  }

  /**
   * 读取 standard-mgr 应用级配置（mini_apps.config）
   */
  async getAppConfig() {
    try {
      const app = await this.db.getOne(`
        SELECT config FROM mini_apps WHERE id = 'standard-mgr'
      `);
      if (!app || !app.config) return {};
      return typeof app.config === 'string' ? JSON.parse(app.config) : app.config;
    } catch (err) {
      logger.warn(`[standard-mgr] getAppConfig error: ${err.message}`);
      return {};
    }
  }

  /**
   * 异步清洗会话（内部实现，编排在 runCleaningPipeline 中声明）
   */
  async _runCleaningAsync({
    chatService,
    userId,
    session,
    standardId,
    documentId,
    revisionId,
    modelId = null,
    lastAnchorBuildAt = null,
  }) {
    let expertId = null;

    try {
      // ── 1. 查找锚点清洗专家 ──
      expertId = await this._ensureAnchorExpert();
      if (!expertId) {
        throw Object.assign(
          new Error('自动创建标准引用清洗专家失败，请手动运行 scripts/setup-anchor-expert.mjs'),
          { status: 500 },
        );
      }

      logger.info(
        `[standard-mgr] 开始清洗: standard=${standardId} doc=${documentId} revision=${revisionId} expert=${expertId}`
      );

      // ── 2. 计算增量范围并清理对应 auto 记录（R15-6） ──
      // manual/user_confirmed 永久保留；未变章节连同已有副本一起跳过。
      const cleaningPlan = await this._getCleaningPlan(
        standardId,
        revisionId,
        lastAnchorBuildAt,
      );
      const deletedCount = await this.deleteAutoRefAnchors(
        standardId,
        revisionId,
        cleaningPlan.outlineIds,
      );
      logger.info(
        `[standard-mgr] 清洗前置清理: sections=${cleaningPlan.outlineIds.length} ` +
        `skipped=${cleaningPlan.skippedSections.length} deleted=${deletedCount} auto rows`
      );

      // ── 3. 创建会话 ──
      const topicId = await chatService.createNewTopic(userId, expertId, `标准清洗 — ${standardId}`, null);

      // ── 4. 构造开工消息 ──
      const content = buildCleanMessage(
        documentId,
        revisionId,
        standardId,
        cleaningPlan.skippedSections,
      );

      // ── 5. 驱动 AgentLoop（带超时） ──
      // 内部发起的会话没有 HTTP 请求体，run 身份得自己带：erix 拿它当 transcript 的
      // request_id，缺了会让每轮对话落库失败（:runId 无值）。
      const cleaningRequestId = newId('std_cleaning_run');
      const result = await new Promise((resolve) => {
        let settled = false;
        const timeoutId = setTimeout(() => {
          if (!settled) { settled = true; resolve({ ok: false, error: `清洗超时（${Math.round(CLEAN_TIMEOUT_MS / 60000)} 分钟）` }); }
        }, CLEAN_TIMEOUT_MS);

        chatService.streamChat(
          {
            topic_id: topicId,
            user_id: userId,
            expert_id: expertId,
            content,
            session,
            request_id: cleaningRequestId,
            // 机器会话不需要人格反思：反思是非流式长请求，必被上游 120s 硬顶掉，
            // 每轮白耗一次并发配额与 token
            disable_reflection: true,
            // R20: 应用级配置模型覆盖专家默认模型（null 时由 chatService 回退）
            model_id: modelId || undefined,
          },
          // onDelta — 清洗不需要实时推送
          () => {},
          // onComplete
          (completeResult) => {
            if (!settled) {
              settled = true;
              clearTimeout(timeoutId);
              resolve({ ok: true, messageId: completeResult.message_id });
            }
          },
          // onError
          (error) => {
            if (!settled) {
              settled = true;
              clearTimeout(timeoutId);
              resolve({ ok: false, error: error.message || String(error) });
            }
          },
        );
      });

      // ── 6. 根据结果更新状态（连锁触发重建）与回填 ──
      if (result.ok) {
        await this.updateAnchorBuildStatus(standardId, 'done');
        logger.info(`[standard-mgr] 清洗完成: standard=${standardId}`);

        // P1-3 触发②：清洗完成后异步执行 gap 回填
        this.runGapBackfill({
          trigger: 'clean_done',
          standard_id: standardId,
        }).catch(err => {
          logger.error(`[standard-mgr] backfill-clean-done failed: ${err.message}`);
        });
      } else {
        await this.updateAnchorBuildStatus(standardId, 'error', result.error);
        logger.warn(`[standard-mgr] 清洗失败: standard=${standardId} error=${result.error}`);
      }
    } catch (err) {
      logger.error(`[standard-mgr] 清洗异常: standard=${standardId} ${err.message}`);
      try {
        await this.updateAnchorBuildStatus(standardId, 'error', err.message);
      } catch (statusErr) {
        logger.error(`[standard-mgr] 更新错误状态失败: ${statusErr.message}`);
      }
    }
  }

  /**
   * 查找绑定 skill-standard-anchor 且启用的专家 ID
   */
  async _findAnchorExpert() {
    const ExpertSkill = this.db.getModel('expert_skill');
    const Expert = this.db.getModel('expert');
    const Skill = this.db.getModel('skill');

    const record = await ExpertSkill.findOne({
      include: [
        { model: Skill, as: 'skill', where: { id: 'skill-standard-anchor' }, required: true },
        { model: Expert, as: 'expert', where: { is_active: true }, required: true },
      ],
      raw: true,
    });

    return record?.expert_id || null;
  }

  /**
   * 确保存在绑定 skill-standard-anchor 且启用的锚点清洗专家
   */
  async _ensureAnchorExpert() {
    const existingExpertId = await this._findAnchorExpert();
    if (existingExpertId) return existingExpertId;

    const Expert = this.db.getModel('expert');
    const ExpertSkill = this.db.getModel('expert_skill');
    const expertName = '标准引用清洗专家';
    const skillId = 'skill-standard-anchor';
    const existingExpert = await Expert.findOne({
      where: { name: expertName },
      raw: true,
    });

    if (existingExpert) {
      await Expert.update(
        { is_active: true },
        { where: { id: existingExpert.id } },
      );
      await ExpertSkill.findOrCreate({
        where: { expert_id: existingExpert.id, skill_id: skillId },
        defaults: { is_enabled: true },
      });
      await ExpertSkill.update(
        { is_enabled: true },
        { where: { expert_id: existingExpert.id, skill_id: skillId } },
      );
      logger.info(`[standard-mgr] 修复锚点清洗专家: expert=${existingExpert.id}`);
      return existingExpert.id;
    }

    const modelExpert = await Expert.findOne({
      where: {
        is_active: true,
        expressive_model_id: { [Op.ne]: null },
      },
      attributes: ['expressive_model_id', 'reflective_model_id'],
      order: [['updated_at', 'DESC']],
      raw: true,
    });
    const expertId = newId('expert');
    await Expert.create({
      id: expertId,
      name: expertName,
      introduction: '通读标准文档全文，识别对其他标准的引用并定位到目标章节，写入引用记录。',
      prompt_template: DEFAULT_PROMPT,
      is_active: true,
      // issue #1176：历史上这里硬编码 60，越出约定的 1–50（写入侧现已硬校验，
      // 旧值靠运行时夹取兼容并刷告警）。现在与 scripts/setup-anchor-expert.mjs 共用
      // 同一个种子常量，两处不会再各写一份。
      max_tool_rounds: ANCHOR_EXPERT_MAX_TOOL_ROUNDS,
      expressive_model_id: modelExpert?.expressive_model_id || null,
      reflective_model_id: modelExpert?.reflective_model_id || null,
    });
    await ExpertSkill.findOrCreate({
      where: { expert_id: expertId, skill_id: skillId },
      defaults: { is_enabled: true },
    });
    await ExpertSkill.update(
      { is_enabled: true },
      { where: { expert_id: expertId, skill_id: skillId } },
    );
    logger.info(`[standard-mgr] 自动创建锚点清洗专家: expert=${expertId}`);
    return expertId;
  }

  /**
   * 更新标准的锚点构建状态
   *
   * R2-2：当 status 转为 done 时，自动调用 _rebuildAnchoredSectionsInTx 生成带锚点副本，
   * 副本生成与状态完成在同一事务内原子化——避免"done 了但副本没建"的中间态。
   * R3-4：status=done 时同时持久化 miss 信息到 needs_review 和 last_anchor_build_error。
   */
  async updateAnchorBuildStatus(standardId, status, errorMessage = null) {
    if (![ANCHOR_BUILD_STATUS.PENDING, ANCHOR_BUILD_STATUS.PROCESSING, ANCHOR_BUILD_STATUS.DONE, ANCHOR_BUILD_STATUS.ERROR].includes(status)) {
      throw new Error(`Invalid anchor_build_status: ${status}`);
    }

    const AppStandard = this._appStandard();
    const updateData = {
      anchor_build_status: status,
      updated_at: new Date(),
    };

    if (status === ANCHOR_BUILD_STATUS.DONE) {
      updateData.last_anchor_build_at = new Date();
      updateData.last_anchor_build_error = null;
    } else if (status === ANCHOR_BUILD_STATUS.ERROR) {
      updateData.last_anchor_build_error = errorMessage || 'Unknown error';
    } else if (status === ANCHOR_BUILD_STATUS.PROCESSING) {
      updateData.last_anchor_build_error = null;
    }

    if (status === ANCHOR_BUILD_STATUS.DONE) {
      const tx = await this.db.sequelize.transaction();
      try {
        const rebuildResult = await this._rebuildAnchoredSectionsInTx(standardId, tx);

        // R3-4：miss 持久化 — 合并到 updateData
        // R4-x：needs_review 统一语义——存在 gap/suspected/invalid 引用或正文 miss 即亮
        const missFields = this._buildMissUpdateData(rebuildResult.misses);
        updateData.needs_review = await this._computeNeedsReview(standardId, tx, rebuildResult.misses);
        updateData.last_anchor_build_error = missFields.last_anchor_build_error;

        await AppStandard.update(updateData, { where: { id: standardId }, transaction: tx });
        await tx.commit();
        const updated = await AppStandard.findByPk(standardId, { raw: true });
        return { standard: updated, rebuild: rebuildResult };
      } catch (error) {
        await tx.rollback();
        throw error;
      }
    }

    await AppStandard.update(updateData, { where: { id: standardId } });
    return { standard: await AppStandard.findByPk(standardId, { raw: true }), rebuild: null };
  }

  /**
   * R3-4：构造 miss 持久化字段（仅 last_anchor_build_error；needs_review 由 _computeNeedsReview 统一计算）
   */
  _buildMissUpdateData(misses) {
    if (!misses || misses.length === 0) {
      return { needs_review: 0, last_anchor_build_error: null };
    }
    const summary = misses.slice(0, 5).map(m =>
      `[${m.ref_anchor_id || m.outline_id}] ${m.reason}`
    ).join('; ');
    const trail = misses.length > 5 ? ` …+${misses.length - 5} more` : '';
    return {
      needs_review: 1,
      last_anchor_build_error: `misses=${misses.length}: ${summary}${trail}`,
    };
  }

  /**
   * R4-x：统一计算 needs_review——存在 gap/suspected/invalid 引用或正文打标 miss 即亮。
   * 消除 done 时（只看 miss）与后续写回（_refreshStandardCounts 看引用）两处语义打架。
   */
  async _computeNeedsReview(standardId, tx, misses) {
    const missNeedsReview = misses && misses.length > 0 ? 1 : 0;
    const RefAnchor = this._refAnchor();
    const pendingCount = await RefAnchor.count({
      where: {
        standard_id: standardId,
        status: [REF_STATUS.GAP, REF_STATUS.SUSPECTED, REF_STATUS.INVALID],
      },
      transaction: tx,
    });
    return (missNeedsReview === 1 || pendingCount > 0) ? 1 : 0;
  }

  /**
   * R3-4：持久化 miss 信息（供 rebuildAnchoredSections 独立调用使用）
   * R4-x：needs_review 也按统一语义计算（不再只看 miss）
   */
  async _persistRebuildMisses(standardId, misses, tx) {
    const AppStandard = this._appStandard();
    const fields = this._buildMissUpdateData(misses);
    await AppStandard.update(
      {
        needs_review: await this._computeNeedsReview(standardId, tx, misses),
        last_anchor_build_error: fields.last_anchor_build_error,
        updated_at: new Date(),
      },
      { where: { id: standardId }, transaction: tx },
    );
  }

  /**
   * 事务内重建带锚点副本（唯一实现，兼顾独立调用与 updateAnchorBuildStatus 调用）
   *
   * R3-1 算法：
   * 1. 按 section 分组，按 occurrence_index 升序处理
   * 2. 顺序扫描：维护 searchFrom 游标，每个锚点从游标后找 source_text 首次出现
   * 3. 回退 1：游标后找不到 → 从 0 搜一次（容忍 agent 输出顺序小偏差）
   * 4. 回退 2：精确匹配失败 → 归一化模糊匹配（全角/半角/空白折叠）
   * 5. 插入标记并更新游标，为下一条锚点保持推进
   *
   * @param {string} standardId
   * @param {object} tx - Sequelize 事务对象
   * @returns {Promise<{sections: number, anchors: number, misses: Array}>}
   */
  async _rebuildAnchoredSectionsInTx(standardId, tx) {
    const RefAnchor = this._refAnchor();
    const AnchoredSection = this._anchoredSection();

    const anchors = await RefAnchor.findAll({
      where: { standard_id: standardId },
      order: [['source_outline_id', 'ASC'], ['occurrence_index', 'ASC']],
      raw: true,
      transaction: tx,
    });

    if (anchors.length === 0) return { sections: 0, anchors: 0, misses: [] };

    const byOutline = {};
    for (const a of anchors) {
      if (!byOutline[a.source_outline_id]) byOutline[a.source_outline_id] = [];
      byOutline[a.source_outline_id].push(a);
    }

    const DocOutline = this.db.getModel('document_outline');
    const outlineIds = Object.keys(byOutline);
    const outlineRows = await DocOutline.findAll({
      where: { id: outlineIds },
      attributes: ['id', 'revision_id', 'original_text', 'text_hash'],
      raw: true,
      transaction: tx,
    });
    const outlineMap = {};
    for (const o of outlineRows) outlineMap[o.id] = o;

    const misses = [];
    let sectionCount = 0;

    for (const [outlineId, outlineAnchors] of Object.entries(byOutline)) {
      const outline = outlineMap[outlineId];
      if (!outline || !outline.original_text) {
        misses.push({ outline_id: outlineId, reason: 'outline or original_text not found' });
        continue;
      }

      // ── R3-1 顺序扫描算法 ──
      let anchoredText = outline.original_text;
      let searchFrom = 0; // 游标：从此位置开始搜索（原文坐标，随插入增长）
      let sectionMisses = 0;

      for (const anchor of outlineAnchors) {
        let pos = -1;
        let method = 'exact';
        let matchEnd = 0; // R4-1: 匹配区间在原文字符坐标系下的结束位置

        // 1. 从游标后精确匹配
        pos = anchoredText.indexOf(anchor.source_text, searchFrom);

        // 2. 回退：游标后找不到 → 全文搜一次（agent 顺序偏差）
        if (pos < 0) {
          pos = anchoredText.indexOf(anchor.source_text, 0);
          if (pos >= 0) method = 'exact_fallback';
        }

        // 3. 回退：归一化模糊匹配（全角冒号等 OCR 差异）
        if (pos < 0) {
          const fuzzy = this._findFuzzy(anchoredText, anchor.source_text, searchFrom);
          if (fuzzy) {
            pos = fuzzy.pos; matchEnd = fuzzy.end; method = 'fuzzy';
          } else {
            const fuzzy0 = this._findFuzzy(anchoredText, anchor.source_text, 0);
            if (fuzzy0) { pos = fuzzy0.pos; matchEnd = fuzzy0.end; method = 'fuzzy_fallback'; }
          }
        }

        // R9-5: 4. 回退：片段近似匹配（OCR 极少打坏全部字符——取 source_text 头部滑动窗口在原文中找）
        if (pos < 0) {
          const approx = this._findApproximate(anchoredText, anchor.source_text, searchFrom);
          if (approx) {
            pos = approx.pos; matchEnd = approx.end; method = 'approximate';
          }
        }

        if (pos >= 0) {
          const marker = `<anchor+${anchor.id}>`;
          // R4-1: 模糊匹配时原文字符跨度 ≠ source_text.length（归一化前后差异），
          // 必须用 _findFuzzy 返回的 end（经 tMap 映射回原文坐标系）
          const end = (method === 'fuzzy' || method === 'fuzzy_fallback' || method === 'approximate')
            ? matchEnd
            : pos + anchor.source_text.length;
          anchoredText = anchoredText.slice(0, end) + marker + anchoredText.slice(end);
          searchFrom = end + marker.length; // 推进游标到插入点之后
        } else {
          sectionMisses++;
          misses.push({
            ref_anchor_id: anchor.id,
            outline_id: outlineId,
            source_text: (anchor.source_text || '').slice(0, 80),
            reason: 'source_text not found (OCR/fuzzy mismatch)',
          });
        }
      }

      const matchedCount = outlineAnchors.length - sectionMisses;

      const existingSection = await AnchoredSection.findOne({
        where: { revision_id: outline.revision_id, outline_id: outlineId },
        transaction: tx,
      });

      if (existingSection) {
        await existingSection.update({
          anchored_text: anchoredText,
          source_text_hash: outline.text_hash,
          anchor_count: matchedCount,
          updated_at: new Date(),
        }, { transaction: tx });
      } else {
        await AnchoredSection.create({
          id: newId('anchored_section'),
          standard_id: standardId,
          revision_id: outline.revision_id,
          outline_id: outlineId,
          anchored_text: anchoredText,
          source_text_hash: outline.text_hash,
          anchor_count: matchedCount,
        }, { transaction: tx });
      }

      sectionCount++;
    }

    return { sections: sectionCount, anchors: anchors.length, misses };
  }

  // ============================================================
  // P0-1: createStandard — 纳管新标准
  // ============================================================

  /**
   * 从文档平台纳管一份标准文档
   *
   * 校验：
   * - 文档存在且已完成处理，或处于 OCR → Clean → Outline → Chunk → Embedding 的处理中状态
   * - 文档类型不限：contract / knowledge / department_doc / standard 均可纳管，
   *   纳管成功后会把该文档的 doc_type 改写为 'standard'（类型改写，见下方步骤 6）
   * - document_id 唯一：同一文档只能纳管一次
   *
   * @param {object} params
   * @param {string} params.document_id - 文档平台 documents.id
   * @param {string} params.standard_type - national / industry / enterprise / international
   * @param {string} params.standard_code - 标准编号
   * @param {string} params.standard_name - 标准名称
   * @param {string} [params.revision_id] - R9-2: 可选指定版本
   * @param {string} [params.user_id] - 操作人 ID
   * @returns {Promise<object>} 创建的 app_standard 记录
   */
  async createStandard({ document_id, standard_type, standard_code, standard_name, revision_id, user_id, enterprise_id }) {
    // ---- 1. 校验文档存在与处理状态（类型不限，纳管时改写为 standard） ----
    const Document = this.db.getModel('document');
    const doc = await Document.findByPk(document_id, {
      attributes: [
        'id',
        'doc_type',
        'processing_status',
        'processing_error_message',
        'current_revision_id',
        'collection_id',
      ],
      raw: true,
    });
    if (!doc) {
      const err = new Error(`Document not found: ${document_id}`);
      err.status = 404;
      throw err;
    }

    const documentReady = doc.processing_status === 'ready';
    if (!documentReady && !DOCUMENT_IN_FLIGHT_STATUSES.includes(doc.processing_status)) {
      if (doc.processing_status === 'error') {
        const err = new Error(
          `Document processing failed: ${doc.processing_error_message || 'unknown error'}`
        );
        err.status = 400;
        throw err;
      }

      const err = new Error(
        `Document processing_status must be 'ready' or an in-flight status (current: ${doc.processing_status}).`
      );
      err.status = 400;
      throw err;
    }

    // ---- 2. 校验 document_id / revision 唯一性 ----
    // R17-3（一文档多版本）：允许同一 document_id 纳管多个版本（revision_id 不同）。
    // 每次纳管必须明确指定 revision_id；若未指定且该文档已有任意标准记录，则拒绝，
    // 防止在不确定版本的情况下重复纳管。仅拒绝「同 document_id + 同 revision_id」的完全重复纳管。
    const AppStandard = this._appStandard();
    const existing = await AppStandard.findOne({
      where: { document_id },
      raw: true,
    });
    if (existing) {
      const duplicateWhere = { document_id };
      if (revision_id) duplicateWhere.current_revision_id = revision_id;
      const dupCheck = revision_id
        ? await AppStandard.findOne({ where: duplicateWhere, raw: true })
        : existing;
      if (dupCheck) {
        const err = new Error(
          `Document already onboarded as standard: ${dupCheck.id} (${dupCheck.standard_code} ${dupCheck.standard_name})`
        );
        err.status = 409;
        throw err;
      }
    }

    // ---- 3. R9-2: 确定版本 —— 若指定 revision_id 则校验其属于该文档 ----
    let effectiveRevisionId = doc.current_revision_id;

    if (revision_id) {
      const DocRevision = this.db.getModel('document_revision');
      const rev = await DocRevision.findOne({
        where: { id: revision_id, document_id },
        attributes: ['id'],
        raw: true,
      });
      if (!rev) {
        const err = new Error(`Revision not found or not belonging to document: ${revision_id}`);
        err.status = 400;
        throw err;
      }
      effectiveRevisionId = revision_id;
    }

    // ---- 4. R11-3: 校验 enterprise_id（如有） ----
    let effectiveEnterpriseId = null;
    if (enterprise_id) {
      const Enterprise = this._enterprise();
      const ent = await Enterprise.findByPk(enterprise_id, { attributes: ['id', 'is_active'], raw: true });
      if (!ent) {
        const err = new Error(`Enterprise not found: ${enterprise_id}`);
        err.status = 400;
        throw err;
      }
      if (!ent.is_active) {
        const err = new Error(`Enterprise is inactive: ${enterprise_id}`);
        err.status = 400;
        throw err;
      }
      effectiveEnterpriseId = enterprise_id;
    }

    // ---- 5. 纳管 ----
    const id = newId('standard');
    const standard = await AppStandard.create({
      id,
      document_id,
      standard_type,
      standard_code,
      standard_name,
      enterprise_id: effectiveEnterpriseId,
      current_revision_id: effectiveRevisionId,
      is_active: true,
      anchor_build_status: ANCHOR_BUILD_STATUS.PENDING,
      reference_count: 0,
      valid_reference_count: 0,
      suspected_reference_count: 0,
      gap_reference_count: 0,
      invalid_reference_count: 0,
      needs_review: 0,
      has_manual_fix: 0,
      manual_fix_count: 0,
      created_by: user_id || null,
    });

    // ---- 6. 类型改写：把文档平台的文档类型改写为 standard ----
    // 设计意图：纳管=把任意类型文档收编为标准，documents.doc_type 同步改写，
    // 保证文档平台/检索侧与 app_standard 侧类型语义一致
    if (doc.doc_type !== 'standard') {
      await Document.update(
        { doc_type: 'standard' },
        { where: { id: document_id } },
      );
    }

    return {
      ...(standard.toJSON ? standard.toJSON() : standard),
      document_ready: documentReady,
    };
  }

  /**
   * R2-5: updateStandard — 更新标准元数据
   *
   * 可更新字段：standard_name, standard_code, standard_type, is_active, enterprise_id
   * R11-5: 扩展 enterprise_id 用于人工修改企业分类标签
   *
   * @param {string} standardId
   * @param {object} updates
   * @returns {Promise<object|null>}
   */
  async updateStandard(standardId, updates = {}) {
    const AppStandard = this._appStandard();
    const standard = await AppStandard.findByPk(standardId, { raw: true });
    if (!standard) return null;

    const allowed = ['standard_name', 'standard_code', 'standard_type', 'is_active', 'enterprise_id'];
    const data = {};
    for (const key of allowed) {
      if (updates[key] !== undefined) {
        data[key] = updates[key];
      }
    }

    // R11-5: 校验 enterprise_id（如有）
    if (data.enterprise_id !== undefined) {
      if (data.enterprise_id !== null) {
        const Enterprise = this._enterprise();
        const ent = await Enterprise.findByPk(data.enterprise_id, { attributes: ['id', 'is_active'], raw: true });
        if (!ent) {
          const err = new Error(`Enterprise not found: ${data.enterprise_id}`);
          err.status = 400;
          throw err;
        }
        if (!ent.is_active) {
          const err = new Error(`Enterprise is inactive: ${data.enterprise_id}`);
          err.status = 400;
          throw err;
        }
      }
    }

    if (Object.keys(data).length === 0) {
      return standard;
    }

    data.updated_at = new Date();
    await AppStandard.update(data, { where: { id: standardId } });
    return await AppStandard.findByPk(standardId, { raw: true });
  }

  // ============================================================
  // R19: deleteStandard — 删除标准及其全部引用锚点数据
  //
  // 删除范围（仅标准域）：
  //   - app_standard
  //   - app_standard_ref_anchor（引用锚点）
  //   - app_standard_anchored_section（带锚点副本）
  //   - 相关清洗 topic 一并归档/删除（见下）
  // 不删除文档平台内容（documents / document_revisions / document_outlines /
  // document_chunks / embeddings），文档平台数据与标准域解耦，删除标准不影响它们。
  //
  // 保护：清洗中（processing）禁止删除，避免 agent 写入过程中被删产生孤儿数据。
  // ============================================================

  async deleteStandard(standardId, { user_id } = {}) {
    const AppStandard = this._appStandard();
    const RefAnchor = this._refAnchor();
    const AnchoredSection = this._anchoredSection();

    const standard = await AppStandard.findByPk(standardId, { raw: true });
    if (!standard) return null;

    // 清洗中禁止删除
    if (standard.anchor_build_status === ANCHOR_BUILD_STATUS.PROCESSING) {
      const err = new Error('标准正在清洗中，无法删除');
      err.status = 409;
      throw err;
    }

    const tx = await this.db.sequelize.transaction();
    try {
      // 1. 删除引用锚点
      const anchorDeleted = await RefAnchor.destroy({
        where: { standard_id: standardId },
        transaction: tx,
      });

      // 2. 删除带锚点副本
      const sectionDeleted = await AnchoredSection.destroy({
        where: { standard_id: standardId },
        transaction: tx,
      });

      // 3. 删除标准主记录
      await AppStandard.destroy({
        where: { id: standardId },
        transaction: tx,
      });

      await tx.commit();

      logger.info(
        `[standard-mgr] deleteStandard: standard=${standardId} deleted ` +
        `(ref_anchor=${anchorDeleted}, anchored_section=${sectionDeleted}) by user=${user_id || 'unknown'}`
      );

      return {
        deleted: true,
        standard_id: standardId,
        deleted_anchors: anchorDeleted,
        deleted_sections: sectionDeleted,
      };
    } catch (err) {
      await tx.rollback();
      throw err;
    }
  }

  // ============================================================
  // R11: 企业花名册 CRUD
  // ============================================================

  /**
   * 列出企业花名册
   * @param {object} [options]
   * @param {boolean} [options.include_counts] 是否附带各企业标准计数
   * @returns {Promise<Array>}
   */
  async listEnterprises(options = {}) {
    const Enterprise = this._enterprise();
    const enterprises = await Enterprise.findAll({
      order: [['name', 'ASC']],
      raw: true,
    });

    if (options.include_counts && enterprises.length > 0) {
      const AppStandard = this._appStandard();
      const counts = await AppStandard.findAll({
        where: { is_active: 1, enterprise_id: { [Op.ne]: null } },
        attributes: ['enterprise_id', [this.db.sequelize.fn('COUNT', this.db.sequelize.col('id')), 'cnt']],
        group: ['enterprise_id'],
        raw: true,
      });
      const countMap = {};
      for (const c of counts) countMap[c.enterprise_id] = Number(c.cnt);

      return enterprises.map(e => ({ ...e, standard_count: countMap[e.id] || 0 }));
    }

    return enterprises;
  }

  /** 获取单个企业 */
  async getEnterprise(enterpriseId) {
    const Enterprise = this._enterprise();
    return await Enterprise.findByPk(enterpriseId, { raw: true });
  }

  /**
   * 新建企业
   * name 唯一冲突 → 409
   */
  async createEnterprise({ name, name_en, description, code_prefixes, user_id }) {
    const Enterprise = this._enterprise();

    // 唯一性检查（DB 有唯一键兜底，这里提前给出友好错误）
    const existing = await Enterprise.findOne({ where: { name }, raw: true });
    if (existing) {
      const err = new Error(`Enterprise name already exists: "${name}" (id: ${existing.id})`);
      err.status = 409;
      throw err;
    }

    const id = newId('app_enterprise');
    const record = await Enterprise.create({
      id,
      name,
      name_en: name_en || null,
      description: description || null,
      code_prefixes: code_prefixes || null,
      is_active: true,
      created_by: user_id || null,
    });

    // 前缀缓存失效
    this._enterprisePrefixCache = null;

    return record.toJSON ? record.toJSON() : record;
  }

  /**
   * 更新企业（改名/停用/描述）
   */
  async updateEnterprise(enterpriseId, updates = {}) {
    const Enterprise = this._enterprise();
    const existing = await Enterprise.findByPk(enterpriseId, { raw: true });
    if (!existing) return null;

    const data = {};
    if (updates.name !== undefined) {
      // 唯一性检查
      const dup = await Enterprise.findOne({
        where: { name: updates.name, id: { [Op.ne]: enterpriseId } },
        raw: true,
      });
      if (dup) {
        const err = new Error(`Enterprise name already exists: "${updates.name}" (id: ${dup.id})`);
        err.status = 409;
        throw err;
      }
      data.name = updates.name;
    }
    if (updates.name_en !== undefined) data.name_en = updates.name_en;
    if (updates.description !== undefined) data.description = updates.description;
    if (updates.code_prefixes !== undefined) data.code_prefixes = updates.code_prefixes || null;
    if (updates.is_active !== undefined) data.is_active = updates.is_active ? 1 : 0;

    if (Object.keys(data).length === 0) return existing;

    data.updated_at = new Date();
    await Enterprise.update(data, { where: { id: enterpriseId } });
    // 前缀缓存失效（可能改了前缀或停用）
    this._enterprisePrefixCache = null;
    return await Enterprise.findByPk(enterpriseId, { raw: true });
  }

  // ============================================================
  // R11-2: classifyPreview — 归属推断预览
  // ============================================================

  /**
   * 根据文档标题 + 封面文本推断标准归属
   *
   * 规则（确定性，不写 AI）：
   * - standard_code 前缀 → standard_type
   * - Q/ 系 → enterprise，再从标题/封面文本匹配花名册企业名
   *
   * @param {{ document_id: string, revision_id: string }}
   * @returns {Promise<{ standard_type: string, standard_code: string, standard_name: string, enterprise_id: string|null, enterprise_name: string|null }>}
   */
  async classifyPreview({ document_id, revision_id }) {
    const Document = this.db.getModel('document');

    // 1. 获取文档标题
    const doc = await Document.findByPk(document_id, {
      attributes: ['id', 'title'],
      raw: true,
    });
    if (!doc) {
      const err = new Error(`Document not found: ${document_id}`);
      err.status = 404;
      throw err;
    }

    const title = doc.title || '';

    // 2. 尝试获取首节文本（用于企业匹配的辅助文本）
    let firstSectionText = '';
    try {
      const DocOutline = this.db.getModel('document_outline');
      const firstOutline = await DocOutline.findOne({
        where: { revision_id, seq: 0 },
        attributes: ['original_text'],
        raw: true,
      });
      if (firstOutline?.original_text) {
        firstSectionText = firstOutline.original_text;
      }
    } catch (_) {
      // 首节获取失败不阻塞主逻辑
    }

    // 3. 从标题解析编号和名称（带动态企业前缀）
    const enterprisePrefixes = await this._loadEnterprisePrefixes();
    const { standard_code, standard_name, standard_type, enterprise_id: entId, enterprise_name: entName } =
      this._parseStandardFromTitle(title, enterprisePrefixes);

    // 4. 企业匹配（仅 enterprise 类型；前缀未命中时用企业名包含匹配兜底）
    let enterprise_id = entId;
    let enterprise_name = entName;

    if (standard_type === 'enterprise' && !enterprise_id) {
      const searchText = (title + ' ' + firstSectionText.slice(0, 500)).toLowerCase();
      const enterprise = await this._matchEnterprise(searchText);
      if (enterprise) {
        enterprise_id = enterprise.id;
        enterprise_name = enterprise.name;
      }
    }

    return { standard_type, standard_code, standard_name, enterprise_id, enterprise_name };
  }

  /**
   * 从标题解析标准编号和名称
   *
   * 现有导入标题多含前缀编号，如：
   * - "QC T 636-2000 汽车电动玻璃升降器" → code=QC/T 636-2000, name=汽车电动玻璃升降器
   * - "GB/T 19001-2016 质量管理体系" → code=GB/T 19001-2016, name=质量管理体系
   *
   * 解析策略：找标题开头的标准编号前缀，剩余部分为名称
   */
  _parseStandardFromTitle(title, enterprisePrefixes = []) {
    if (!title || !title.trim()) {
      return { standard_code: '', standard_name: '', standard_type: '', enterprise_id: null, enterprise_name: null };
    }

    const trimmed = title.trim();

    let standard_code = '';
    let standard_name = trimmed;
    let matchedEnterprise = null; // { id, name } —— 前缀命中的企业分类标签

    // 1. 动态企业前缀优先（Q-JL、Q-JLY、Q/JL 等）
    //    必须放在通用 Q 形态之前：避免 "Q-JLY J7111029E" 被 /^(Q[/\s]*[\d.\-]+)/ 截成 "Q-"
    //    按长度降序：避免短前缀（Q-JL）抢占长前缀（Q-JLY）
    const sortedEnt = [...enterprisePrefixes].sort((a, b) => b.prefix.length - a.prefix.length);
    for (const ep of sortedEnt) {
      const esc = ep.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // 边界断言：前缀后必须是行尾/分隔符/数字，防止 Q-JL 误匹配 Q-JLY
      const re = new RegExp(`^${esc}(?=$|[\\s/\\-]|\\d)[\\s/\\-]*[A-Z]?\\d+(?:[.\\-]\\d+)*[A-Z]?(?:[-–]\\d{4})?`, 'i');
      const m = trimmed.match(re);
      if (m) {
        standard_code = this._beautifyCode(m[0].replace(/\s+/g, ' '));
        standard_name = trimmed.slice(m[0].length).trim().replace(/^[\s\-—–]+/, '');
        matchedEnterprise = { id: ep.enterprise_id, name: ep.enterprise_name };
        break;
      }
    }

    // 2. 通用标准前缀（企业前缀未命中时）
    if (!matchedEnterprise) {
      const prefixPatterns = [
        /^(GB[/\s]*T?\s*[\d.\-]+)/i,
        /^(ISO[/\s]*[\d.\-]+)/i,
        /^(IEC[/\s]*[\d.\-]+)/i,
        /^(Q[/\s]*[\d.\-]+)/i,
        /^([A-Z]{1,4}[/\s]*T?\s*[\d.\-]+)/i,  // QC/T, JB/T, YC/T 等行业标准
      ];

      for (const pattern of prefixPatterns) {
        const m = trimmed.match(pattern);
        if (m) {
          standard_code = m[1].replace(/\s+/g, '');  // 去除多余空格：QC T → QCT, 但保留 /
          // 美化常见格式：QCT636 → QC/T 636, GBT19001 → GB/T 19001
          standard_code = this._beautifyCode(standard_code);
          standard_name = trimmed.slice(m[0].length).trim().replace(/^[\s\-—–]+/, '');
          break;
        }
      }
    }

    const standard_type = matchedEnterprise
      ? 'enterprise'
      : this._inferStandardType(standard_code, enterprisePrefixes);

    return {
      standard_code,
      standard_name,
      standard_type,
      enterprise_id: matchedEnterprise ? matchedEnterprise.id : null,
      enterprise_name: matchedEnterprise ? matchedEnterprise.name : null,
    };
  }

  /**
   * 美化标准编号格式
   * QCT6362000 → QC/T 636-2000
   * GBT190012016 → GB/T 19001-2016
   */
  _beautifyCode(raw) {
    if (!raw) return raw;

    // 在常见组织后缀后插入 /：QCT → QC/T, GBT → GB/T, JBT → JB/T
    let code = raw;
    code = code.replace(/^(GB|QC|JB|YC|TW|DB)(T)(\d)/i, '$1/T $3');
    code = code.replace(/^(ISO|IEC)(\d)/i, '$1 $2');
    code = code.replace(/^(Q)(\d)/i, '$1/$2');

    // 如果还是纯连写数字，尝试在字母→数字交界处插入空格
    if (!code.includes(' ') && !code.includes('/')) {
      code = code.replace(/([A-Z])(\d)/i, '$1 $2');
    }

    return code;
  }

  /**
   * 根据标准编号前缀推断类型（确定性规则）
   */
  _inferStandardType(code, enterprisePrefixes = []) {
    if (!code) return '';

    const upperCode = code.toUpperCase().trim();
    const normalized = upperCode.replace(/[/\s-]+/g, '');

    if (/^GB/.test(normalized) && !/^GBT/.test(normalized)) {
      // 纯 GB 不带 T 也是国标（如 GB 1495-2002）
      // 但 normalized 去掉 / 后 GBT 也可能变成 GBT, 需要特殊处理
      if (normalized.startsWith('GBT')) return 'national';
      return 'national';
    }
    if (/^GBT/.test(normalized)) return 'national';
    if (/^ISO/.test(normalized)) return 'international';
    if (/^IEC/.test(normalized)) return 'international';

    // 行业前缀优先于企业前缀（决策 5：企业标准命名规则是 Q-企业代号，冲突概率低）
    const industryPrefixes = ['QC', 'JB', 'YC', 'TW', 'DB', 'CB', 'JT', 'JTJ', 'SY', 'SH', 'HG', 'NB', 'DL', 'SD', 'YD'];
    for (const prefix of industryPrefixes) {
      if (normalized.startsWith(prefix)) return 'industry';
    }

    // 企业前缀（动态，含连字符/斜杠形态，如 Q-JL → QJL）
    if (enterprisePrefixes.length > 0) {
      for (const ep of enterprisePrefixes) {
        const epNorm = this._normalizeCode(ep.prefix);
        if (epNorm && normalized.startsWith(epNorm)) return 'enterprise';
      }
    }

    // 兜底：Q 系企业标准（Q/、Q空格、Q数字）
    if (/^Q[/\s]/.test(upperCode) || /^Q\d/.test(upperCode)) return 'enterprise';

    return '';
  }

  /**
   * 在文本中匹配花名册企业名（包含匹配）
   * 辅助推断，可错可改——不静默创建
   */
  async _matchEnterprise(searchText) {
    if (!searchText || searchText.length < 2) return null;

    const Enterprise = this._enterprise();
    const all = await Enterprise.findAll({
      where: { is_active: true },
      attributes: ['id', 'name'],
      order: [['name', 'DESC']], // 长名优先（如"浙江吉利"优于"吉利"）
      raw: true,
    });

    for (const ent of all) {
      if (searchText.includes(ent.name.toLowerCase())) {
        return ent;
      }
    }

    return null;
  }
}

/**
 * R17-1：构造清洗开工消息（原位于 handlers/standards/clean.js，随编排收编迁入 service）
 */
function buildCleanMessage(documentId, revisionId, standardId, skippedSections = []) {
  const skippedSectionText = skippedSections.length > 0
    ? skippedSections
      .map(section => `- outline_id=${section.outline_id}，title=${section.title || '（无标题）'}`)
      .join('\n')
    : '- 无（首次清洗或没有可跳过的已完成章节）';

  return `请对以下标准文档执行完整的引用清洗（含外部引用和内部交叉引用）。

文档 ID: ${documentId}
版本 ID: ${revisionId}
标准 ID: ${standardId}

### 增量/断点续洗
以下章节的 text_hash 与已落库的锚点副本一致，表示它们已完成处理。请跳过这些章节：
${skippedSectionText}
跳过章节不得调用 read_section_context、list_section_references 或 write_anchor_result。
除上述章节外，其余章节必须按下面的阶段 2 逐批读取并写入；没有锚点副本或 hash 不一致的章节是本次需要处理的范围。

请按以下流程执行：

### 阶段 1：获取章节结构
1. 调用 list_revision_sections 获取章节列表，记录 outline_id → title 映射

### 阶段 2：读写交替（核心）
2. **逐批读**：每轮调用 1-3 个 read_section_context（建议 1-3 节），跳过"规范性引用文件""参考文献""前言""范围"等书目章。**读完立刻分析并写入，不攒！**
3. **立刻写**：读完当前这批后，立即识别所有引用并调用 write_anchor_result 写入：
   - 外部引用：对其他标准（GB/T、ISO、QC/T 等）的引用，先落 gap（定位在阶段 3 做）
   - 内部交叉引用：对本文档其他章节的引用（如"符合 3.2.2 条""见 4.3"等），从步骤 1 的章节列表匹配目标 outline_id，直接落 valid
4. **写入前查重**：写某个 section 前先调 list_section_references 看一眼已有记录，从 max(existing_index)+1 开始编号，同 source_text/同 target 的不重复写
5. 写入后立刻回到步骤 2 读下一批，不攒、不等
   效率目标：每批 1-3 章节，~30 轮覆盖全部 51 章节

### 阶段 2.5：长章节必须翻页读完（关键！）
- read_section_context 返回 page_has_more=true 时，**必须**用 page_next_offset 作为 page 继续调用，直到 page_has_more=false 为止
- **禁止**只读第一页就跳过剩余内容；禁止用 read_revision_content 一次性读大节（全文 >5000 字符会被工具结果摘要化，你只能看到摘要看不到正文）
- 返回 overlap_lines>0 表示本页与上一页有行重叠（embedding 上下文连续性设计），写锚点时按 from_line 去重，**不要把重叠处的引用写两遍**
- 读完每页**立即**写该页发现的引用，再翻下一页（与读写交替一致，防止翻页过程中遗忘）
- 同一章节翻页各页共用一个 outline_id，occurrence_index 按页累计递增，不要跨页重复从 0 编号

### 阶段 3：补定位
6. 对已写入的外部 gap 引用，逐条定位目标文档/章节并回写

### 阶段 3.5：完成前 gap 检查（阶段 2 全部完成后执行一次，必须执行）
7. **阶段 2 全部章节处理完毕后**，调用一次 list_reference_gaps(standard_id) 检查剩余 gap：
  - **刚完成清洗时 gap 列表为空属正常**（阶段 2 尚未对任何 gap 做过定位尝试），不要因为"gap 为空"就反复调用或打转，直接进入阶段 3 补定位
  - 如果还有 **尚未尝试处理** 的 gap，**禁止**输出“完成/处理完毕/最终报告”，必须继续做阶段 3
  - 如果这些 gap 你已经逐条尝试定位，但因为系统内缺少对应标准、没有合适版本、没有足够线索等原因仍无法回填，则**允许保留 gap 并收尾**
  - 收尾时必须明确说明：哪些 gap 已尝试处理但仍无法定位，以及无法定位的原因
8. 阶段 3 中，外部引用定位必须优先组合使用以下工具：
  - find_documents_by_standard_code
  - find_documents_by_standard_name
  - get_document_revisions
  - select_revision_candidate
  - find_section_candidates
9. **禁止跳过阶段 3**：即使阶段 2 已经把所有外部引用先落成 gap，也不代表任务完成；gap 只是待回填中间态，不是最终完成态

### 版本选择规则（阶段 3 定位时必须遵守）
- 引用注明了具体版本年份（如 "GB/T xxxx-2016"）→ select_revision_candidate 传 hints.year（如 "2016"）精确匹配
- 引用只说"最新版"/未注明年份 → 调用 select_revision_candidate 时**不带 year/label**，并在 hints.source_publish_date 传入**本标准（源文档）的发布日期**：
  - 工具优先按 publish_date 选择 ≤ 源文档发布日的最新版本（"最新版只采用比档期文档发布更早的版本"）
  - 若版本无 publish_date，工具回退 revision_no 降序返回第一个
- **禁止**仅凭直觉选 revision_no 最大的版本而不考虑发布时序；多个候选无法唯一确定时落 suspected

⚠️ 关键约束：
- source_outline_id 必须是 list_revision_sections 返回的 outline_id 的**逐字复制**
- **禁止重复读取（关键！）**：某个 outline 的正文一旦已被 read_section_context 完整读过（page_has_more=false），**不得再次读取**同一 outline，除非是翻页续读。章节列表（list_revision_sections）每轮返回的内容相同，**不要反复调用它刷新列表**——只有第一次进入阶段 2 或需要确认章节 ID 时才调用。重复读取会把相同内容反复累积进上下文，导致请求超出模型窗口而失败（已发生：GB 11552 因前 5 轮重复读同一章节撑爆 128k 窗口）。
- **跨 outline 独立**：每个 outline 是独立引用作用域，**禁止跨 outline 去重**。同一标准出现在 3.x 章和 4.x 章 → 各写一条，不要因为"另一个章节写过了"就跳过
- **逐子节扫描**：read_section_context 返回的原文按 \`##\` 分界为独立子节，每个子节必须扫描
- OCR 可能导致章节边界不准（如 3.15.1 的正文出现在 3.16 的 chunk 中），读到正文后以正文为准，不要因为 outline 标题对不上就跳过内容
- **收尾门槛**：只有在你已经执行过 list_reference_gaps，并对剩余 gap 逐条尝试过定位后，才允许输出“阶段3完成”“清洗完成”“最终报告”等结束语；允许存在“已尝试但暂时无法回填”的 gap

请开始。`;
}

export default StandardMgrService;
