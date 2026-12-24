/**
 * Stream Controller - SSE 流式聊天控制器
 *
 * API 设计：
 * - POST /api/chat - 发送消息给 Expert（content 在 body 中）
 * - GET /api/chat/stream?expertId=xxx - SSE 订阅 Expert 的消息流
 *
 * 核心概念：
 * - 用户与 Expert 对话，不是与 Topic 对话
 * - Topic 是后端自动管理的，通过 SSE 事件通知前端刷新
 *
 * 使用 Sequelize ORM 进行数据库操作
 */

import logger from '../../lib/logger.js';
import Utils from '../../lib/utils.js';
import { newId } from '../../lib/id.js';
import { getSystemSettingService } from '../services/system-setting.service.js';
import { getPermissionService } from '../services/permission.service.js';

/**
 * request runtime 相位定义（内存态状态机，与 DB chat_requests.status 解耦）
 *
 * 状态转移图：
 *   accepted  -> running | stopping | stopped | failed
 *   running   -> recovering | stopping | stopped | completed | failed
 *   recovering-> running | stopping | stopped | failed
 *   stopping  -> stopped
 *   stopped / completed / failed 为终态，不再迁出
 */
const RUNTIME_PHASE = {
  ACCEPTED: 'accepted',
  RUNNING: 'running',
  RECOVERING: 'recovering',
  STOPPING: 'stopping',
  STOPPED: 'stopped',
  COMPLETED: 'completed',
  FAILED: 'failed',
};

const RUNTIME_TERMINAL_PHASES = new Set([
  RUNTIME_PHASE.STOPPED,
  RUNTIME_PHASE.COMPLETED,
  RUNTIME_PHASE.FAILED,
]);

const RUNTIME_ALLOWED_TRANSITIONS = {
  [RUNTIME_PHASE.ACCEPTED]: [RUNTIME_PHASE.RUNNING, RUNTIME_PHASE.STOPPING, RUNTIME_PHASE.STOPPED, RUNTIME_PHASE.FAILED],
  [RUNTIME_PHASE.RUNNING]: [RUNTIME_PHASE.RECOVERING, RUNTIME_PHASE.STOPPING, RUNTIME_PHASE.STOPPED, RUNTIME_PHASE.COMPLETED, RUNTIME_PHASE.FAILED],
  [RUNTIME_PHASE.RECOVERING]: [RUNTIME_PHASE.RUNNING, RUNTIME_PHASE.STOPPING, RUNTIME_PHASE.STOPPED, RUNTIME_PHASE.FAILED],
  [RUNTIME_PHASE.STOPPING]: [RUNTIME_PHASE.STOPPED],
  [RUNTIME_PHASE.STOPPED]: [],
  [RUNTIME_PHASE.COMPLETED]: [],
  [RUNTIME_PHASE.FAILED]: [],
};

// stopping/终态条目正常由执行管线即时收口删除；超过该时长仍残留视为管线回调缺失，允许清扫。
// 注意：TTL 必须保守（与请求最长执行时间同级），过早清扫会丢失 stop_requested 信号，
// 导致 abort 失败后仍在执行的管线在下一检查点读不到停止命令。
const RUNTIME_STALE_SWEEP_MS = 30 * 60 * 1000;

// ============================================================
// #1264：running 请求的自愈结算（启动期 + 周期）
// ============================================================
// 事实（生产库只读侦察，见 issue #1264）：跑起来之后 `chat_requests` 只在两端被写——
// 「用户消息落库（saveUserMessageAndBindRequest）」与「终稿落库
// （saveAssistantMessageAndBindRequest / onComplete / onError）」；中间的上下文压缩、
// buildContext、recall、全部 LLM 轮次与工具执行**一次都不写**。
// ⇒ DB 的 `updated_at` 静默期 ≈ **整个 run 的执行时长**（实测 125 个 completed 最长 779s），
//   所以它只能用来判断「这行是不是死进程留下的」，**不能**用来判断「活着的 run 有没有进展」。
//
// 因此判活分两层：
//   ① 跨进程（进程已死）：DB `updated_at` 陈旧超阈值 ⇒ 结算。单实例部署下这类行只可能是
//      死进程留下的；阈值 30min = 2.3× 实测最长 run（779s），与既有
//      `REQUEST_RUNNING_TIMEOUT_MS` / `RUNTIME_STALE_SWEEP_MS`（同为 30min，注释写明
//      「与请求最长执行时间同级」）一致。
//   ② 本进程内（进程活着）：看**内存心跳** `last_progress_at`（零 DDL、不写库），
//      由 `_touchRequestProgress()` 在每次 onDelta / 相位转移时刷新。心跳静默期只受
//      「单步最大耗时」约束（一次 LLM 调用 / 一次工具调用，现网超时上限 300s），
//      不是整个 run ⇒ 一个跑 13min 的正常请求心跳每秒都在动，不会被误杀；
//      而 promise 泄漏/挂住的 run 心跳停摆，超阈值后被结算。
const RUNNING_SETTLEMENT_SILENCE_MS = 30 * 60 * 1000;
// 周期结算间隔：远小于阈值，保证「死掉之后 30min + ≤5min」内被收口。
const RUNNING_SETTLEMENT_INTERVAL_MS = 5 * 60 * 1000;
// 零 DDL：枚举里没有 interrupted，用 failed + 固定文案
// （与 AppClock 的 `interrupted_by_restart` 同型：启动期把未闭合记录结算掉）。
const RUNNING_SETTLEMENT_ERROR_MESSAGE = '进程中断，请求未完成';

class StreamController {
  constructor(db, chatService) {
    this.db = db;
    this.chatService = chatService;
    this.Topic = db.getModel('topic');
    this.Message = db.getModel('message');
    this.ChatRequest = db.getModel('chat_request');
    this.Expert = db.getModel('expert');
    this.systemSettingService = getSystemSettingService(db);
    this.permissionService = getPermissionService(db);
    // 存储活跃的 SSE 连接：Map<expertId, Set<{userId, res}>>
    this.expertConnections = new Map();
    // 活跃请求的统一 runtime 真相源：Map<requestId, RequestRuntimeState>
    // RequestRuntimeState = {
    //   request_id, expert_id, user_id,
    //   phase, stop_requested, round, recovery_attempt,
    //   has_active_transport, round_snapshot_ref,
    //   created_at, updated_at
    // }
    //
    // 状态真相源分层约定：
    // - activeRequests：request 生命周期的内存真相源（phase / stop_requested 驱动一切决策）
    // - requestStore：chat_requests 表的读缓存投影，不是独立真相源
    // - chat_requests 表：持久化终态（accepted/running/completed/failed/stopped/timeout），
    //   recovering/stopping 为内存态相位，不落库
    //
    // 字段职责：
    // - phase / stop_requested：决策字段，stop/recover/complete/error 全部以此为依据
    // - has_active_transport：观测字段（chat-service 经共享引用维护，stopRequest abort 后回填），
    //   仅用于日志与调试，不作为停止或恢复决策依据
    // - round_snapshot_ref：观测元信息 { round, taken_at }；真实快照按分层保留在
    //   chat-service._executeLLMRounds 闭包内，此处不复制消息体
    this.activeRequests = new Map();
    // 存储聊天请求状态：Map<requestId, requestRecord>
    this.requestStore = new Map();
    this.REQUEST_STORE_MAX = 1000;
    this.REQUEST_STORE_TTL_MS = 30 * 60 * 1000;
    this.REQUEST_RUNNING_TIMEOUT_MS = 30 * 60 * 1000;
    this.requestMaintenanceReady = false;
    this.requestMaintenancePromise = null;
    // #1264 running 请求结算（启动一次 + 定时）
    this.requestSettlementTimer = null;
    this.requestSettlementRunning = false;
    // 事件序号：Map<expertId:userId, number>
    this.eventSequences = new Map();
    // 最新游标：Map<expertId:userId, { latest_message_id: string | null }>
    this.latestCursors = new Map();
  }

  // ============================================================
  // Request Runtime State Store（统一状态真相源）
  // ============================================================

  /**
   * 创建 request runtime state（初始相位 accepted）
   */
  _createRuntimeState(request_id, { expert_id, user_id }) {
    const now = new Date().toISOString();
    const state = {
      request_id,
      expert_id,
      user_id,
      phase: RUNTIME_PHASE.ACCEPTED,
      stop_requested: false,
      round: 0,
      recovery_attempt: 0,
      has_active_transport: false,
      round_snapshot_ref: null,
      created_at: now,
      updated_at: now,
      // #1264：内存心跳（ms）。只在有进展时刷新，用来区分「本进程在跑」与「本进程挂住」。
      last_progress_at: Date.now(),
    };
    this.activeRequests.set(request_id, state);
    this._sweepStaleRuntimeStates();
    return state;
  }

  _getRuntimeState(request_id) {
    return this.activeRequests.get(request_id) || null;
  }

  /**
   * request 级停止信号：执行管线各检查点统一读取该字段
   */
  _isStopRequested(request_id) {
    return this.activeRequests.get(request_id)?.stop_requested === true;
  }

  /**
   * runtime 相位转移（唯一入口）
   * - 终态与 stopping 之后的非法迁出会被忽略，避免停止语义被覆盖
   * - 其他非预期转移仅告警并放行，不阻塞执行管线
   */
  _transitionRuntimeState(request_id, nextPhase, patch = {}) {
    const state = this.activeRequests.get(request_id);
    if (!state) return null;

    const prevPhase = state.phase;
    const cleanPatch = {};
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) cleanPatch[key] = value;
    }

    if (prevPhase === nextPhase) {
      Object.assign(state, cleanPatch, { updated_at: new Date().toISOString(), last_progress_at: Date.now() });
      return state;
    }

    const allowed = RUNTIME_ALLOWED_TRANSITIONS[prevPhase] || [];
    if (!allowed.includes(nextPhase)) {
      // 终态与 stopping 是停止语义的保护区，非法迁出直接忽略
      if (RUNTIME_TERMINAL_PHASES.has(prevPhase) || prevPhase === RUNTIME_PHASE.STOPPING) {
        logger.debug(`[StreamController] 忽略保护区相位迁出: ${request_id} ${prevPhase} -> ${nextPhase}`);
        return state;
      }
      logger.warn(`[StreamController] 非预期相位转移（仍放行）: ${request_id} ${prevPhase} -> ${nextPhase}`);
    }

    Object.assign(state, cleanPatch, {
      phase: nextPhase,
      updated_at: new Date().toISOString(),
      last_progress_at: Date.now(),
    });
    if (RUNTIME_TERMINAL_PHASES.has(nextPhase)) {
      state.has_active_transport = false;
    }

    logger.info(`[StreamController] request 相位转移: ${request_id} ${prevPhase} -> ${nextPhase}`, {
      round: state.round,
      recovery_attempt: state.recovery_attempt,
      stop_requested: state.stop_requested,
    });
    return state;
  }

  /**
   * 清扫残留 runtime state（执行管线正常会自行收口删除，这里仅兜底）：
   * 覆盖 stopping 与 stopped/completed/failed 终态的残留条目，
   * 统一使用保守 TTL（RUNTIME_STALE_SWEEP_MS），保证不会与仍在执行的管线竞争 stop_requested。
   */
  _sweepStaleRuntimeStates() {
    const now = Date.now();
    for (const [requestId, state] of this.activeRequests.entries()) {
      const sweepable = state.phase === RUNTIME_PHASE.STOPPING || RUNTIME_TERMINAL_PHASES.has(state.phase);
      if (!sweepable) continue;

      const updatedAt = Date.parse(state.updated_at || 0);
      if (Number.isNaN(updatedAt)) continue;

      if (now - updatedAt > RUNTIME_STALE_SWEEP_MS) {
        logger.warn(`[StreamController] 清扫残留 runtime state: ${requestId} (phase=${state.phase})`);
        this.activeRequests.delete(requestId);
      }
    }
  }

  async _createRequestRecord(data) {
    const now = new Date().toISOString();
    const record = {
      request_id: data.request_id,
      original_request_id: data.original_request_id || null,
      topic_id: data.topic_id || null,
      user_id: data.user_id,
      expert_id: data.expert_id,
      content: data.content,
      model_id: data.model_id || null,
      task_id: data.task_id || null,
      working_path: data.working_path || null,
      status: data.status || 'accepted',
      user_message_id: data.user_message_id || null,
      assistant_message_id: data.assistant_message_id || null,
      error_message: data.error_message || null,
      created_at: now,
      updated_at: now,
      started_at: data.started_at || null,
      completed_at: data.completed_at || null,
    };

    await this.ChatRequest.create(record);
    this.requestStore.set(record.request_id, record);
    this._cleanupRequestStore();
    return record;
  }

  async _getRequestRecord(request_id) {
    const cached = this.requestStore.get(request_id) || null;
    if (cached) return cached;

    const record = await this.ChatRequest.findOne({
      where: { request_id },
      raw: true,
    });
    if (record) {
      this.requestStore.set(request_id, record);
      this._cleanupRequestStore();
    }
    return record || null;
  }

  async _reconcileRequestRecord(request_id) {
    const record = await this._getRequestRecord(request_id);
    if (!record) return null;

    if (record.user_message_id && record.assistant_message_id) {
      return record;
    }

    const messages = await this.Message.findAll({
      where: {
        request_id,
        user_id: record.user_id,
        expert_id: record.expert_id,
      },
      attributes: ['id', 'role', 'created_at'],
      order: [['created_at', 'ASC']],
      raw: true,
    });

    let userMessageId = record.user_message_id || null;
    let assistantMessageId = record.assistant_message_id || null;

    for (const message of messages) {
      if (!userMessageId && message.role === 'user') {
        userMessageId = message.id;
      }
      if (!assistantMessageId && message.role === 'assistant') {
        assistantMessageId = message.id;
      }
      if (userMessageId && assistantMessageId) break;
    }

    if (userMessageId === record.user_message_id && assistantMessageId === record.assistant_message_id) {
      return record;
    }

    return await this._updateRequestRecord(request_id, {
      user_message_id: userMessageId,
      assistant_message_id: assistantMessageId,
    });
  }

  async _settleStaleAcceptedRequests() {
    const cutoff = new Date(Date.now() - this.REQUEST_RUNNING_TIMEOUT_MS);

    const [updatedCount] = await this.ChatRequest.update({
      status: 'timeout',
      error_message: '请求未能开始执行，已在系统恢复时自动收口',
      completed_at: new Date(),
      updated_at: new Date(),
    }, {
      where: {
        status: 'accepted',
        started_at: null,
        updated_at: {
          [this.db.Op.lte]: cutoff,
        },
      },
    });

    if (updatedCount > 0) {
      logger.warn(`[StreamController] 自动收口 ${updatedCount} 个陈旧未开始请求`);
    }
  }

  /**
   * 打一次内存心跳（不写库）。执行管线每推一个 delta / 每次相位转移都会走到这里。
   * 热路径（逐 token）：只做一次 Map.get + 数值赋值，不分配对象。
   */
  _touchRequestProgress(request_id) {
    const state = this.activeRequests.get(request_id);
    if (!state) return;
    state.last_progress_at = Date.now();
  }

  /**
   * 该 request 是否由**本进程**正在执行（内存真相源 activeRequests + 内存心跳）。
   *
   * 用于「不许误杀活着的 run」：本进程持有非终态相位、且心跳在阈值内 ⇒ 无论 DB 里的
   * `updated_at` 多陈旧都不结算。心跳静默期只受「单步最大耗时」约束，所以一个跑十几分钟
   * 的正常请求（DB 一行都没写）心跳仍在动。
   *
   * 反过来，本进程持有但**心跳也陈旧**超阈值 ⇒ 视为 promise 泄漏/挂住（管线还占着相位
   * 却不再推进），允许结算——这是「周期结算」相对「启动期结算」的增量价值。
   *
   * 终态相位（completed/stopped/failed）不算在跑：管线已收口，DB 仍停在 running
   * 只可能是那次收口写丢了，结算成 failed 是当前可用的最接近真相。
   */
  _isRequestOwnedByThisProcess(request_id) {
    const state = this.activeRequests.get(request_id);
    if (!state) return false;
    if (RUNTIME_TERMINAL_PHASES.has(state.phase)) return false;

    const lastProgressAt = Number.isFinite(state.last_progress_at)
      ? state.last_progress_at
      : Date.parse(state.updated_at || 0);
    if (!Number.isFinite(lastProgressAt) || lastProgressAt <= 0) return false;

    return Date.now() - lastProgressAt <= RUNNING_SETTLEMENT_SILENCE_MS;
  }

  /**
   * 结算「进程中断」遗留的 running 请求（#1264）。
   *
   * 判据：`status='running' AND updated_at <= now - RUNNING_SETTLEMENT_SILENCE_MS`
   * 且**不是本进程在跑的**。结算为 `failed` + 固定 error_message（零 DDL），
   * 于是 `retryRequest` 的 409 判据（只拦 accepted/running）自动放行。
   *
   * 幂等：WHERE 带 `status='running'`，第二次跑候选集为空 / 影响行数 0。
   * 并发安全：管线自己的收口写不带 WHERE status，后写者赢；本结算带 WHERE status，
   * 行已变终态时影响 0 行，不会覆盖真实终态。
   *
   * @param {{reason?: 'startup'|'periodic'|'manual'}} options
   * @returns {Promise<{reason: string, scanned: number, settled: number, request_ids: string[], skipped: string[]}>}
   */
  async settleStaleRunningRequests({ reason = 'periodic' } = {}) {
    const empty = { reason, scanned: 0, settled: 0, request_ids: [], skipped: [] };
    const cutoff = new Date(Date.now() - RUNNING_SETTLEMENT_SILENCE_MS);

    let candidates;
    try {
      candidates = await this.ChatRequest.findAll({
        where: {
          status: 'running',
          updated_at: { [this.db.Op.lte]: cutoff },
        },
        attributes: ['request_id', 'updated_at'],
        raw: true,
      });
    } catch (error) {
      logger.error(`[StreamController] running 结算候选查询失败（${reason}）: ${error.message}`);
      return empty;
    }

    const scannedIds = (candidates || []).map((row) => row?.request_id).filter(Boolean);
    const skipped = [];
    const targets = [];
    for (const requestId of scannedIds) {
      if (this._isRequestOwnedByThisProcess(requestId)) {
        skipped.push(requestId);
        continue;
      }
      targets.push(requestId);
    }

    if (skipped.length > 0) {
      logger.warn(`[StreamController] running 结算跳过本进程在跑的请求 ${skipped.length} 个（${reason}）: ${skipped.join(',')}`);
    }

    if (targets.length === 0) {
      logger.debug(`[StreamController] running 结算无候选（${reason}）: scanned=${scannedIds.length}`);
      return { ...empty, scanned: scannedIds.length, skipped };
    }

    let updatedCount = 0;
    try {
      [updatedCount] = await this.ChatRequest.update({
        status: 'failed',
        error_message: RUNNING_SETTLEMENT_ERROR_MESSAGE,
        completed_at: new Date(),
        updated_at: new Date(),
      }, {
        where: {
          status: 'running',
          request_id: { [this.db.Op.in]: targets },
          updated_at: { [this.db.Op.lte]: cutoff },
        },
      });
    } catch (error) {
      logger.error(`[StreamController] running 结算写库失败（${reason}）: ${error.message}`);
      return { ...empty, scanned: scannedIds.length, skipped };
    }

    if (updatedCount > 0) {
      // requestStore 是 DB 行的读缓存投影：不清掉会让 getRequestStatus/retryRequest
      // 继续读到 status='running'，把刚放行的重试又堵回 409。
      for (const requestId of targets) {
        this.requestStore.delete(requestId);
      }
      logger.warn(`[StreamController] 自动收口 ${updatedCount} 个中断的 running 请求（${reason}）: ${targets.join(',')}`);
    }

    return {
      reason,
      scanned: scannedIds.length,
      settled: updatedCount,
      request_ids: targets,
      skipped,
    };
  }

  /**
   * 启动 running 结算（#1264）：立即跑一次（启动期结算）+ 周期跑（覆盖进程活着但
   * 某个 run 的 promise 泄漏/被 GC 掉的情形）。
   * 幂等：重复调用不叠加定时器。
   */
  async startRequestSettlement() {
    if (this.requestSettlementTimer) return;

    // #1271：启动横幅必须在**动手之前**、且整条启动路径恰好一条。
    // 判据：只看到这一行就能回答「作业已注册吗、参数是多少」——阈值 + 周期 + 启动期立即结算。
    // 位置放在结算之前：若启动期结算本身挂住/抛错，收尾再打横幅就会和「根本没注册」
    // 在日志里长得一模一样（这正是 #1271 要消除的歧义）。
    logger.info(
      `[StreamController] running 请求结算作业已启用（startup-settle=立即，启动期先结算一次）: `
      + `silence=${RUNNING_SETTLEMENT_SILENCE_MS}ms(${RUNNING_SETTLEMENT_SILENCE_MS / 60000}min), `
      + `interval=${RUNNING_SETTLEMENT_INTERVAL_MS}ms(${RUNNING_SETTLEMENT_INTERVAL_MS / 60000}min)`
    );

    try {
      await this.settleStaleRunningRequests({ reason: 'startup' });
    } catch (error) {
      logger.error(`[StreamController] 启动期 running 结算失败（非致命）: ${error.message}`);
    }

    this.requestSettlementTimer = setInterval(() => {
      if (this.requestSettlementRunning) return;
      this.requestSettlementRunning = true;
      this.settleStaleRunningRequests({ reason: 'periodic' })
        .catch((error) => {
          logger.error(`[StreamController] 周期 running 结算失败: ${error.message}`);
        })
        .finally(() => {
          this.requestSettlementRunning = false;
        });
    }, RUNNING_SETTLEMENT_INTERVAL_MS);
    // 不因这个定时器拖住进程退出
    if (typeof this.requestSettlementTimer.unref === 'function') {
      this.requestSettlementTimer.unref();
    }
  }

  stopRequestSettlement() {
    if (this.requestSettlementTimer) {
      clearInterval(this.requestSettlementTimer);
      this.requestSettlementTimer = null;
      logger.info('[StreamController] running 请求结算已停止');
    }
  }

  async _ensureRequestMaintenanceReady() {
    if (this.requestMaintenanceReady) return;
    if (this.requestMaintenancePromise) {
      await this.requestMaintenancePromise;
      return;
    }

    this.requestMaintenancePromise = (async () => {
      await this._settleStaleAcceptedRequests();
      this.requestMaintenanceReady = true;
    })();

    try {
      await this.requestMaintenancePromise;
    } finally {
      this.requestMaintenancePromise = null;
    }
  }

  /**
   * 更新 chat_request 记录：读整条（缓存优先）→ 合并 patch → 整行覆盖写。
   *
   * #1303 两条语义（都只为「终态不可被倒写」服务）：
   *
   * 1. `options.onlyFromStatuses`（**原子条件更新**，不是读后判断）：给 where 追加
   *    `status IN (...)`，用影响行数裁决。命中 0 行 = DB 当前状态不在允许集合里
   *    （典型是 stopRequest 已抢先收口成 stopped）⇒ 跳过状态推进：
   *      · **不写 requestStore**（否则内存说 running、DB 说 stopped，缓存优先读继续撒谎）；
   *      · 返回 null，调用方据此补写被守卫挡掉的其它合法字段；
   *      · 不抛异常、不打 error/warn（这是正常竞态），只留 debug 痕迹。
   *    必须在 SQL 里裁决：本 helper 自身是 read-modify-write，在外面「先读再决定」仍然留 TOCTOU。
   * 2. patch **不含 `status` 键**时，SET 里**排除 status 列**（where 也不加 status 条件）。
   *    整行覆盖写会把缓存里的 status 一并写回，于是「只补 user_message_id」的调用
   *    也能把 stopped 复活成 running —— 这条把该通路彻底堵死（requestStore 的内存合并照旧）。
   *
   * 默认（不传 options）**无守卫**，行为与改动前逐字一致：终态写（completed/failed/stopped）
   * 必须走无守卫路径，否则执行管线自己收不了口。守卫是**按调用点选择**的。
   *
   * 语义变更（#1303，与 stopRequest 注释对照阅读）：running 推进被条件化之后，
   * `stopRequest()` 的乐观收口从「可能被在跑的管线写回」变成**权威**。
   * 于是 DB `status='stopped'` 的含义是「**停止已生效，但管线可能仍在收尾**」，
   * 不再是「管线已退出」。**不要拿 `status='stopped'` 判断进程是否空闲**
   * （空闲与否看 `activeRequests` 的 runtime 相位，那里才有 recovering/stopping）。
   *
   * @param {string} request_id
   * @param {object} patch - 要改的字段；不含 status 时 status 列不参与 UPDATE
   * @param {{ onlyFromStatuses?: string[] }} [options] - 状态迁移守卫（可选，默认无守卫）
   * @returns {Promise<object|null>} 合并后的记录；守卫未命中（或记录不存在）时为 null
   */
  async _updateRequestRecord(request_id, patch, options = {}) {
    const existing = await this._getRequestRecord(request_id);
    if (!existing) return null;

    const next = {
      ...existing,
      ...patch,
      updated_at: new Date().toISOString(),
    };

    const updates = {
      original_request_id: next.original_request_id,
      topic_id: next.topic_id,
      user_id: next.user_id,
      expert_id: next.expert_id,
      model_id: next.model_id,
      task_id: next.task_id,
      user_message_id: next.user_message_id,
      assistant_message_id: next.assistant_message_id,
      status: next.status,
      content: next.content,
      working_path: next.working_path,
      error_message: next.error_message,
      started_at: next.started_at,
      completed_at: next.completed_at,
      updated_at: next.updated_at,
    };

    // #1303 语义 2：patch 没带 status 就不许 SET status（缓存里的 status 不许复活终态）
    const statusInPatch = patch !== null
      && typeof patch === 'object'
      && Object.prototype.hasOwnProperty.call(patch, 'status');
    if (!statusInPatch) {
      delete updates.status;
    }

    const where = { request_id };
    // #1303 语义 1：只有「本次确实在写 status」时条件才有意义（patch 不含 status 时
    // 加了条件只会让一次合法的非状态写凭空丢行）。
    const onlyFromStatuses = statusInPatch && Array.isArray(options?.onlyFromStatuses) && options.onlyFromStatuses.length > 0
      ? options.onlyFromStatuses
      : null;
    if (onlyFromStatuses) {
      where.status = { [this.db.Op.in]: onlyFromStatuses };
    }

    // Sequelize Model.update() 返回 [affectedCount]：这就是原子裁决的结果
    const [affectedCount] = await this.ChatRequest.update(updates, { where });

    if (onlyFromStatuses && affectedCount === 0) {
      // #1303 跟进（缺陷 A）：影响 0 行**不能**直接当成「守卫拒绝」。MySQL 驱动下
      // `Model.update()` 返回的影响行数是 **changed rows**、不是 matched rows：要写的值与现值
      // 逐项相同时（典型是 status 已是 running、`updated_at` 列只到秒、同一秒内重复推进）
      // 守卫其实命中了却照样报 0 行（真机 12 轮压测里约 20 次），旧判定会让
      // `_transitionRequestStatus` 返回假 false、并多发一条补写 UPDATE。
      // 守卫本身仍是在 SQL 里裁决的，这里只是给「0 行」归因：补读一次 DB 现值做三分。
      const fresh = await this.ChatRequest.findOne({ where: { request_id }, raw: true });
      if (!fresh || !onlyFromStatuses.includes(fresh.status)) {
        // 真·守卫未命中：现值不在允许集合（典型是 stopRequest 已收口成 stopped），或行已被删
        logger.debug(
          `[StreamController] 跳过 status→${next.status}：当前状态不在 [${onlyFromStatuses.join(', ')}] 内` +
          `（多为 stopRequest 已收口），不动 requestStore: ${request_id}`
        );
        return null;
      }
      // 守卫命中、只是值没变 ⇒ 视为已推进，继续往下走缓存同步
      logger.debug(
        `[StreamController] status→${next.status} 值未变化，视为已推进` +
        `（MySQL changed rows 语义下影响 0 行，DB 现值本就是 ${fresh.status}）: ${request_id}`
      );
    }

    // #1303 跟进（缺陷 B）：缓存必须跟着 DB 走，**不许**用本次调用开头读到的快照整行覆盖。
    // `_getRequestRecord()` 是缓存优先读，缓存里的陈旧 status 会让 retry 的 409 判据与
    // getRequestStatus 继续读到已被倒写的状态（#1303 验收实测：DB=stopped、cache=running ⇒ 仍 409）。
    // DB 写与缓存写**不是一个原子动作**：这中间 stopRequest 之类别的写可能已经落进缓存，
    // 所以只做「把本次 patch 就地并入」，绝不整行覆盖；返回值仍是 next（签名与类型不变）。
    const cached = this.requestStore.get(request_id);
    if (cached) {
      // patch 不含 status 时 status 键根本不在 patch 里 ⇒ 缓存里的 status 原样保留（缺陷 B 止血点）
      Object.assign(cached, patch, { updated_at: next.updated_at });
    } else if (statusInPatch) {
      // 缓存里没有该条，但本次确实在写 status ⇒ status 是权威值，可以整条落缓存
      this.requestStore.set(request_id, next);
    } else {
      // 既没有该条、本次又没有权威 status：next.status 只是开头那次读到的快照，可能已陈旧
      // ⇒ 不回填缓存，让下一次读回落到 DB
      this.requestStore.delete(request_id);
    }
    this._cleanupRequestStore();
    return next;
  }

  /**
   * #1303：带状态守卫地推进 status，且**守卫不命中时不丢其它字段**。
   *
   * `WHERE ... AND status IN (...)` 命中 0 行会整条 UPDATE 一起跳过，于是同一 patch 里
   * 的 topic_id / started_at / error_message 也会被顺手吃掉（话题归组、耗时统计随之坏掉）。
   * 所以状态与其它字段分开写：先带守卫写状态（含其余字段），没命中再用**不含 status** 的
   * patch 补写其余字段（`_updateRequestRecord` 的语义 2 保证这次补写绝不碰 status 列）。
   *
   * @returns {Promise<boolean>} true=状态已推进；false=已被终态挡住（终态优先）
   */
  async _transitionRequestStatus(request_id, patch, options = {}) {
    const updated = await this._updateRequestRecord(request_id, patch, options);
    if (updated) return true;

    const rest = { ...patch };
    delete rest.status;
    if (Object.keys(rest).length > 0) {
      await this._updateRequestRecord(request_id, rest);
    }
    return false;
  }

  _cleanupRequestStore() {
    const now = Date.now();
    const terminalStatuses = new Set(['completed', 'failed', 'stopped', 'timeout']);

    for (const [requestId, record] of this.requestStore.entries()) {
      if (!terminalStatuses.has(record.status)) continue;

      const updatedAt = Date.parse(record.updated_at || record.created_at || 0);
      if (Number.isNaN(updatedAt)) continue;
      if (now - updatedAt > this.REQUEST_STORE_TTL_MS) {
        this.requestStore.delete(requestId);
      }
    }

    if (this.requestStore.size <= this.REQUEST_STORE_MAX) {
      return;
    }

    const removable = [...this.requestStore.entries()]
      .filter(([, record]) => terminalStatuses.has(record.status))
      .sort((a, b) => Date.parse(a[1].updated_at || a[1].created_at || 0) - Date.parse(b[1].updated_at || b[1].created_at || 0));

    for (const [requestId] of removable) {
      if (this.requestStore.size <= this.REQUEST_STORE_MAX) break;
      this.requestStore.delete(requestId);
    }
  }

  _serializeRequestRecord(record) {
    if (!record) return null;

    return {
      request_id: record.request_id,
      original_request_id: record.original_request_id,
      topic_id: record.topic_id,
      user_message_id: record.user_message_id,
      assistant_message_id: record.assistant_message_id,
      status: record.status,
      error_message: record.error_message,
      created_at: record.created_at,
      updated_at: record.updated_at,
      started_at: record.started_at || null,
      completed_at: record.completed_at || null,
      can_retry: ['failed', 'stopped'].includes(record.status),
    };
  }

  _getSequenceKey(expert_id, user_id) {
    return `${expert_id}:${user_id}`;
  }

  _nextSequence(expert_id, user_id) {
    const key = this._getSequenceKey(expert_id, user_id);
    const next = (this.eventSequences.get(key) || 0) + 1;
    this.eventSequences.set(key, next);
    return next;
  }

  _getCurrentSequence(expert_id, user_id) {
    return this.eventSequences.get(this._getSequenceKey(expert_id, user_id)) || 0;
  }

  _updateLatestCursor(expert_id, user_id, latest_message_id) {
    this.latestCursors.set(this._getSequenceKey(expert_id, user_id), {
      latest_message_id: latest_message_id || null,
    });
  }

  _getLatestCursor(expert_id, user_id) {
    return this.latestCursors.get(this._getSequenceKey(expert_id, user_id)) || { latest_message_id: null };
  }

  /**
   * 校验用户是否有权限访问指定专家
   * @param {string} userId - 用户ID
   * @param {string} expertId - 专家ID
   * @returns {Promise<{ allowed: boolean, reason: string | null }>}
   */
  async checkExpertAccess(userId, expertId) {
    try {
      const expert = await this.Expert.findOne({
        where: { id: expertId },
        attributes: ['id', 'is_active'],
        raw: true,
      });

      if (!expert) {
        return { allowed: false, reason: 'EXPERT_NOT_FOUND' };
      }

      if (!expert.is_active) {
        return { allowed: false, reason: 'EXPERT_INACTIVE' };
      }

      const hasAccess = await this.permissionService.canAccessExpert(userId, expertId);
      if (!hasAccess) {
        return { allowed: false, reason: 'NO_ACCESS' };
      }

      return { allowed: true, reason: null };
    } catch (error) {
      logger.error('[StreamController] checkExpertAccess error:', error.message);
      return { allowed: false, reason: 'CHECK_FAILED' };
    }
  }

  /**
   * 发送消息 - POST /api/chat
   * content 在 body 中，触发 Expert 处理并通过 SSE 推送响应
   */
  async sendMessage(ctx) {
    try {
      await this._ensureRequestMaintenanceReady();

      // 标准化任务主键字段：优先使用 task_db_id，兼容 task_id
      const { content, expert_id, model_id, task_id, task_db_id, working_path, topic_id: requestedTopicId } = ctx.request.body;
      // 标准化：task_db_id 为语义明确的字段名，task_id 为兼容字段
      const normalizedTaskDbId = task_db_id || task_id || null;

      if (!content) {
        ctx.error('缺少必要参数：content');
        return;
      }

      if (!expert_id) {
        ctx.error('缺少必要参数：expert_id');
        return;
      }

      const user_id = ctx.state.session.id;

      // 校验用户是否有权限访问该专家
      const accessCheck = await this.checkExpertAccess(user_id, expert_id);
      if (!accessCheck.allowed) {
        // 统一返回 403，避免专家枚举侧信道
        ctx.error('无权访问该专家', 403);
        return;
      }

      // 检查 SSE 连接是否存在
      const connections = this.expertConnections.get(expert_id);
      const hasConnection = connections && [...connections].some(c => c.user_id === user_id);

      if (!hasConnection) {
        // 返回错误码告知前端需要重连 SSE
        ctx.status = 410;
        ctx.error('SSE 连接不存在，请重新建立连接', 410, { code: 'SSE_NOT_CONNECTED' });
        return;
      }

      // 优先使用调用方显式传入的 topic_id；未传时再获取或创建活跃 Topic
      const topic_id = requestedTopicId || await this.getOrCreateActiveTopic(user_id, expert_id, normalizedTaskDbId);

      // 创建 request_id（一次流式生成请求的唯一标识）
      const request_id = newId('chat_request');

      await this._createRequestRecord({
        request_id,
        topic_id,
        user_id,
        expert_id,
        content,
        model_id,
        task_id: normalizedTaskDbId,  // 存储标准化后的主键
        working_path,
        status: 'accepted',
      });

      // 异步处理消息，不等待完成
      this.processMessageAsync({
        request_id,
        topic_id,
        user_id,
        expert_id,
        content,
        model_id,
        task_id: normalizedTaskDbId,  // 使用标准化后的主键
        working_path,
        session: ctx.state.session,
      });

      // 立即返回成功，消息将通过 SSE 推送
      ctx.success({
        request_id,
        topic_id,
      });

    } catch (error) {
      logger.error('Send message error:', error);
      ctx.error(error.message || '发送消息失败');
    }
  }

  /**
   * 查询聊天请求状态
   * GET /api/chat/requests/:request_id
   */
  async getRequestStatus(ctx) {
    await this._ensureRequestMaintenanceReady();

    const { request_id } = ctx.params;
    const user_id = ctx.state.session.id;

    if (!request_id) {
      ctx.error('缺少 request_id 参数', 400);
      return;
    }

    const record = await this._reconcileRequestRecord(request_id);
    if (!record || record.user_id !== user_id) {
      ctx.error('请求不存在', 404);
      return;
    }

    const accessCheck = await this.checkExpertAccess(user_id, record.expert_id);
    if (!accessCheck.allowed) {
      ctx.error('无权访问该专家', 403);
      return;
    }

    ctx.success(this._serializeRequestRecord(record));
  }

  /**
   * 重试聊天请求
   * POST /api/chat/requests/:request_id/retry
   */
  async retryRequest(ctx) {
    try {
      await this._ensureRequestMaintenanceReady();

      const { request_id } = ctx.params;
      const user_id = ctx.state.session.id;

      if (!request_id) {
        ctx.error('缺少 request_id 参数', 400);
        return;
      }

      const originalRequest = await this._getRequestRecord(request_id);
      if (!originalRequest || originalRequest.user_id !== user_id) {
        ctx.error('请求不存在', 404);
        return;
      }

      const accessCheck = await this.checkExpertAccess(user_id, originalRequest.expert_id);
      if (!accessCheck.allowed) {
        ctx.error('无权访问该专家', 403);
        return;
      }

      if (originalRequest.status === 'completed') {
        ctx.success({
          ...this._serializeRequestRecord(originalRequest),
          message: '请求已完成，无需重试',
        });
        return;
      }

      if (['accepted', 'running'].includes(originalRequest.status)) {
        ctx.error('请求仍在执行中，暂不允许重试', 409);
        return;
      }

      const newRequestId = newId('chat_request');
      const retryRecord = await this._createRequestRecord({
        request_id: newRequestId,
        original_request_id: originalRequest.request_id,
        topic_id: originalRequest.topic_id,
        user_id: originalRequest.user_id,
        expert_id: originalRequest.expert_id,
        content: originalRequest.content,
        model_id: originalRequest.model_id,
        task_id: originalRequest.task_id,
        working_path: originalRequest.working_path,
        status: 'accepted',
        user_message_id: originalRequest.user_message_id,
      });

      this.processMessageAsync({
        request_id: newRequestId,
        topic_id: originalRequest.topic_id,
        user_id: originalRequest.user_id,
        expert_id: originalRequest.expert_id,
        content: originalRequest.content,
        model_id: originalRequest.model_id,
        task_id: originalRequest.task_id,
        working_path: originalRequest.working_path,
        session: ctx.state.session,
        skip_user_message_persist: !!originalRequest.user_message_id,
        existing_user_message_id: originalRequest.user_message_id,
      });

      ctx.success({
        ...this._serializeRequestRecord(retryRecord),
        message: '请求已重新提交',
      });
    } catch (error) {
      logger.error('[StreamController] retryRequest error:', error);
      ctx.error(error.message || '重试请求失败');
    }
  }

  /**
   * 获取该用户在该 Expert 下的所有活跃连接
   * @param {string} expert_id - 专家ID
   * @param {string} user_id - 用户ID
   * @returns {Array<{user_id: string, res: ServerResponse}>} 活跃连接数组
   */
  _getUserConnections(expert_id, user_id) {
    const connections = this.expertConnections.get(expert_id);
    if (!connections || connections.size === 0) {
      return [];
    }

    // 找到该用户的所有活跃连接（支持多标签页）
    const userConnections = [];
    for (const conn of connections) {
      if (conn.user_id === user_id && !conn.res.writableEnded) {
        userConnections.push(conn);
      }
    }
    return userConnections;
  }

  /**
   * 向该用户的所有连接广播 SSE 事件
   * @param {Array} connections - 连接数组
   * @param {string} event - 事件名称
   * @param {object} data - 事件数据
   */
  _broadcastToConnections(expert_id, user_id, connections, event, data) {
    const sequence = this._nextSequence(expert_id, user_id);
    const payload = { sequence, ...data };
    const eventData = `id: ${sequence}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const conn of connections) {
      if (!conn.res.writableEnded) {
        try {
          conn.res.write(eventData);
        } catch (err) {
          logger.warn(`Failed to write to connection: ${err.message}`);
        }
      }
    }
  }

  /**
   * 异步处理消息并通过 SSE 推送响应
   * 支持多标签页：向该用户的所有连接广播消息
   */
  async processMessageAsync({ request_id, topic_id, user_id, expert_id, content, model_id, task_id, working_path, session, skip_user_message_persist = false, existing_user_message_id = null }) {
    // 获取该用户在该 Expert 下的所有活跃连接
    const userConnections = this._getUserConnections(expert_id, user_id);

    if (userConnections.length === 0) {
      logger.warn(`No active SSE connections for user: ${user_id}, expert: ${expert_id}`);
      await this._updateRequestRecord(request_id, {
        status: 'failed',
        error_message: 'SSE 连接不存在，无法处理请求',
      });
      return;
    }

    logger.info(`Broadcasting to ${userConnections.length} connection(s) for user: ${user_id}`);
    const runtimeState = this._createRuntimeState(request_id, { expert_id, user_id });
    this._transitionRuntimeState(request_id, RUNTIME_PHASE.RUNNING);
    const startedAt = new Date().toISOString();
    // #1303：status→running 必须是**条件更新**（只从 accepted/running 出发）。stopRequest()
    // 可能已经抢先收口成 stopped，那之后的状态推进一律作废（终态不可倒写）；
    // 但 topic_id / error_message / started_at 是合法字段，守卫不命中时仍要落库（helper 里分开写）。
    const statusAdvanced = await this._transitionRequestStatus(request_id, {
      status: 'running',
      topic_id,
      error_message: null,
      started_at: startedAt,
    }, {
      onlyFromStatuses: ['accepted', 'running'],
    });
    if (!statusAdvanced) {
      logger.debug(`[StreamController] 状态未推进到 running（已被终态收口或记录已不存在），其余字段已补齐: ${request_id}`);
    }

    try {
      // 使用 ChatService 处理流式对话
      await this.chatService.streamChat(
        {
          request_id,
          topic_id,
          user_id,
          expert_id,
          content,
          model_id,
          task_id,
          working_path,  // 传递当前工作目录路径
          session,  // 直接传递 session 对象，chatService 只透传
          skip_user_message_persist,
          existing_user_message_id,
          shouldStop: () => this._isStopRequested(request_id),
          runtimeState,  // 共享 runtime 真相源，chatService 更新 round/recovery 等观测字段
        },
        // onDelta - 流式数据回调（广播到所有连接）
        (delta) => {
          // #1264：任何 delta 都是「这个 run 还活着」的证据（纯内存心跳，不写库）
          this._touchRequestProgress(request_id);
          if (delta.type === 'start') {
            this._broadcastToConnections(expert_id, user_id, userConnections, 'start', {
              request_id,
              topic_id: delta.topic_id,
              is_new_topic: delta.is_new_topic || false
            });
            const startTopicId = delta.topic_id || topic_id;
            // #1303：本处就是「点中止后立刻重试 ⇒ 409」的主因——一个**延迟到达、且没被
            // await** 的 start delta 能把 stopRequest 刚写的 stopped 复活成 running。
            // 它必须在 SQL 里带状态守卫，且 topic_id 不许被守卫顺手吃掉。
            //
            // onDelta 是**同步回调**：全仓调用方都是 `onDelta?.({...})`（lib/agent/agent-loop.js、
            // lib/tool-calling-executor.js、lib/llm-kit-adapters/provider-adapter.js 等），
            // 无人 `await onDelta`，所以这里**无法真 await**（改了签名也没人接）。
            // 因此显式接住 Promise 并降级成 warn：写库失败不许拖挂执行管线，
            // 也不许留「异常静默消失」的裸 fire-and-forget。
            this._transitionRequestStatus(request_id, {
              status: 'running',
              topic_id: startTopicId,
            }, {
              onlyFromStatuses: ['accepted', 'running'],
            }).catch((error) => {
              logger.warn(
                `[StreamController] start delta 落库失败（不阻断流；状态收口由 onComplete/onError/stopRequest 负责）: ${error.message}`,
                { request_id }
              );
            });
          } else if (delta.type === 'user_message_saved') {
            // #1303：这个 patch 不含 status —— 改动前它会整行覆盖写，把缓存里的 status
            // （可能已是 stopped）一起写回 DB，等于「只补个 message_id 却能复活状态」。
            // 现在 patch 不含 status 时 status 列直接不进 SET（见 _updateRequestRecord 语义 2）。
            // 同 onDelta 的 start 分支：同步回调里无法 await，显式接住 Promise，不留裸 fire-and-forget。
            this._updateRequestRecord(request_id, {
              user_message_id: delta.message_id || existing_user_message_id || null,
            }).catch((error) => {
              logger.warn(
                `[StreamController] user_message_saved 落库失败（不阻断流）: ${error.message}`,
                { request_id }
              );
            });
          } else if (delta.type === 'delta') {
            this._broadcastToConnections(expert_id, user_id, userConnections, 'delta', {
              request_id,
              content: delta.content
            });
          } else if (delta.type === 'reasoning_delta') {
            // 思考内容增量事件（DeepSeek R1、GLM-Z1、Qwen3 等支持）
            this._broadcastToConnections(expert_id, user_id, userConnections, 'reasoning_delta', {
              request_id,
              content: delta.content
            });
          } else if (delta.type === 'tool_call') {
            this._broadcastToConnections(expert_id, user_id, userConnections, 'tool_call', {
              request_id,
              ...delta,
            });
          } else if (delta.type === 'tool_result') {
            // 单个工具执行完成，实时推送结果
            this._broadcastToConnections(expert_id, user_id, userConnections, 'tool_result', {
              request_id,
              result: delta.result
            });
          } else if (delta.type === 'topic_updated') {
            // 上下文压缩创建了新 Topic，通知前端刷新
            this._broadcastToConnections(expert_id, user_id, userConnections, 'topic_updated', {
              request_id,
              topicsCreated: delta.topicsCreated
            });
          } else if (delta.type === 'tool_limit_warning' || delta.type === 'tool_limit_reached') {
            this._broadcastToConnections(expert_id, user_id, userConnections, delta.type, {
              request_id,
              ...delta,
            });
          } else if (delta.type === 'round_dropped') {
            // issue #1323（erix 0.39 #1192）：max_tokens 截断带 tool_use ⇒ 引擎整轮作废，
            // 宿主已回滚累积串；转发给前端清掉已流出的作废草稿（不改状态机，run 仍在 running）。
            this._broadcastToConnections(expert_id, user_id, userConnections, 'round_dropped', {
              request_id,
              ...delta,
            });
          } else if (delta.type === 'recovering') {
            // 状态机统一入口：running -> recovering
            this._transitionRuntimeState(request_id, RUNTIME_PHASE.RECOVERING, {
              round: typeof delta.round === 'number' ? delta.round : undefined,
              recovery_attempt: typeof delta.attempt === 'number' ? delta.attempt : undefined,
            });
            this._broadcastToConnections(expert_id, user_id, userConnections, 'recovering', {
              request_id,
              ...delta,
            });
          } else if (delta.type === 'recovered') {
            // 状态机统一入口：recovering -> running（当前轮已重新发起）
            this._transitionRuntimeState(request_id, RUNTIME_PHASE.RUNNING);
            this._broadcastToConnections(expert_id, user_id, userConnections, 'recovered', {
              request_id,
              ...delta,
            });
          }
        },
        // onComplete - 完成回调（广播到所有连接）
        (result) => {
          logger.info('[StreamController] stream complete', {
            request_id,
            topic_id: result.message?.topic_id || topic_id,
            assistant_message_id: result.message?.id || null,
            user_message_id: result.user_message_id || existing_user_message_id || null,
          });
          const state = this._getRuntimeState(request_id);
          if (state?.stop_requested) {
            // stopped 是强终态：complete 不得覆盖停止语义
            logger.warn('[StreamController] onComplete 被忽略：request 已接受停止命令', { request_id });
            this._transitionRuntimeState(request_id, RUNTIME_PHASE.STOPPED);
            this.activeRequests.delete(request_id);
            return;
          }

          this._transitionRuntimeState(request_id, RUNTIME_PHASE.COMPLETED);
          if (result.message?.id) {
            this._updateLatestCursor(expert_id, user_id, result.message.id);
          }
          this._updateRequestRecord(request_id, {
            status: 'completed',
            topic_id: result.message?.topic_id || topic_id,
            user_message_id: result.user_message_id || existing_user_message_id || null,
            assistant_message_id: result.message?.id || null,
            error_message: null,
            completed_at: new Date().toISOString(),
          });
          this._broadcastToConnections(expert_id, user_id, userConnections, 'complete', {
            request_id,
            ...result,
          });
          this.activeRequests.delete(request_id);
        },
        // onError - 错误回调（广播到所有连接）
        (error) => {
          logger.error('Stream chat error:', error);
          logger.error('[StreamController] stream error detail', {
            request_id,
            expert_id,
            user_id,
            message: error.message || '流式处理失败',
          });
          const state = this._getRuntimeState(request_id);
          if (state?.stop_requested || error.message === 'Request aborted by user') {
            // 停止命令已被接受（或 transport abort 回传）：统一收口为 stopped，不再广播 error
            this._transitionRuntimeState(request_id, RUNTIME_PHASE.STOPPED);
            this._updateRequestRecord(request_id, {
              status: 'stopped',
              error_message: '请求已停止',
              completed_at: new Date().toISOString(),
            });
            this.activeRequests.delete(request_id);
            return;
          }
          this._transitionRuntimeState(request_id, RUNTIME_PHASE.FAILED);
          this._updateRequestRecord(request_id, {
            status: 'failed',
            error_message: error.message || '流式处理失败',
            completed_at: new Date().toISOString(),
          });
          this._broadcastToConnections(expert_id, user_id, userConnections, 'error', {
            request_id,
            message: error.message || '流式处理失败'
          });
          this.activeRequests.delete(request_id);
        }
      );
    } catch (error) {
      logger.error('Process message error:', error);
      const state = this._getRuntimeState(request_id);
      if (state?.stop_requested || error.message === 'Request aborted by user') {
        this._transitionRuntimeState(request_id, RUNTIME_PHASE.STOPPED);
        await this._updateRequestRecord(request_id, {
          status: 'stopped',
          error_message: '请求已停止',
          completed_at: new Date().toISOString(),
        });
        this.activeRequests.delete(request_id);
        return;
      }
      this._transitionRuntimeState(request_id, RUNTIME_PHASE.FAILED);
      this._updateRequestRecord(request_id, {
        status: 'failed',
        error_message: error.message || '处理失败',
        completed_at: new Date().toISOString(),
      });
      this._broadcastToConnections(expert_id, user_id, userConnections, 'error', {
        request_id,
        message: error.message || '处理失败'
      });
      this.activeRequests.delete(request_id);
    }
  }

  /**
   * 停止请求（request 级取消，而非 transport 级 abort）
   *
   * 语义：
   * 1. 先将 runtime state 切换为 stopping 并设置 stop_requested（停止命令已被接受）
   * 2. 若当前存在活跃 transport，再执行 abort（仅为实现动作之一，不定义 stop 成败）
   * 3. 若处于 recovery backoff 或其他检查点之间，执行管线会在下一检查点读取 stop_requested 退出
   * 4. 统一进入 stopped：广播 stopped 事件 + DB 收口
   *
   * 返回值反映“request 是否已接受停止命令”，而非底层 socket 是否存在。
   *
   * #1303 语义变更（重要）：running 推进已改成条件更新（只从 accepted/running 出发），
   * 本方法收尾那次 `status='stopped'` 收口（无守卫）因此从「可能被在跑的管线写回」
   * 变成**权威**——它写完不会被迟到 delta 翻回 running。
   * 代价是语义变了：DB `status='stopped'` 现在只意味着「**停止已生效**」，
   * 管线**可能仍在收尾**（abort 是 best-effort，recovery backoff / 检查点之间的收尾还会跑一会儿）。
   * **不要拿 `status='stopped'` 判断进程是否空闲**：空闲与否看 `activeRequests` 的 runtime
   * 相位（那里才有 recovering/stopping，也才是真相源）；retry 的 409 判据同理，
   * 它读的是「是否已接受停止」，不是「管线是否退出」。
   */
  async stopRequest(request_id, user_id) {
    const state = this._getRuntimeState(request_id);

    if (!state) {
      // 内存态缺失（如进程重启）：回退到 DB 记录做 request 级收口
      const record = await this._getRequestRecord(request_id);
      if (!record || record.user_id !== user_id) {
        return { success: false, aborted: false, expert_id: null };
      }
      if (!['accepted', 'running'].includes(record.status)) {
        return { success: false, aborted: false, expert_id: record.expert_id };
      }

      await this._updateRequestRecord(request_id, {
        status: 'stopped',
        error_message: '请求已停止',
        completed_at: new Date().toISOString(),
      });
      const recordConnections = this._getUserConnections(record.expert_id, user_id);
      this._broadcastToConnections(record.expert_id, user_id, recordConnections, 'stopped', { request_id });
      logger.info(`[StreamController] stopRequest 通过 DB 收口（无内存态）: ${request_id}`);
      return { success: true, aborted: false, expert_id: record.expert_id };
    }

    if (state.user_id !== user_id) {
      return { success: false, aborted: false, expert_id: null };
    }

    if (state.stop_requested) {
      // 停止命令已被接受，幂等返回，不重复广播
      return { success: true, aborted: false, expert_id: state.expert_id, already_stopping: true };
    }

    // 1. 先改 runtime state：request 级取消已被接受
    this._transitionRuntimeState(request_id, RUNTIME_PHASE.STOPPING, { stop_requested: true });

    // 2. 再尝试 abort 当前活跃 transport（best-effort）
    let aborted = false;
    try {
      aborted = await this.chatService.abortRequest(state.expert_id, request_id);
    } catch (error) {
      logger.warn(`[StreamController] stopRequest abort transport 失败（不影响停止语义）: ${error.message}`);
    }
    state.has_active_transport = false;

    // 3. 统一进入 stopped
    this._transitionRuntimeState(request_id, RUNTIME_PHASE.STOPPED);

    const userConnections = this._getUserConnections(state.expert_id, user_id);
    this._broadcastToConnections(state.expert_id, user_id, userConnections, 'stopped', { request_id });

    await this._updateRequestRecord(request_id, {
      status: 'stopped',
      error_message: '请求已停止',
      completed_at: new Date().toISOString(),
    });

    return {
      success: true,
      aborted,
      expert_id: state.expert_id,
    };
  }

  /**
   * 获取或创建用户与 Expert 的活跃 Topic
   * @param {string} user_id - 用户ID
   * @param {string} expert_id - 专家ID
   * @param {string} task_id - 任务ID（可选，任务工作空间模式）
   * @returns {Promise<string>} topic_id
   */
  async getOrCreateActiveTopic(user_id, expert_id, task_id = null) {
    // 构建查询条件
    const whereClause = {
      user_id,
      expert_id,
      status: 'active',
    };
    
    // 如果有 task_id，只查找同一任务的对话
    if (task_id) {
      whereClause.task_id = task_id;
    }

    // 查找该用户与 Expert 的最近活跃 Topic
    const existingTopic = await this.Topic.findOne({
      where: whereClause,
      order: [['updated_at', 'DESC']],
      raw: true,
    });

    if (existingTopic) {
      return existingTopic.id;
    }

    // 创建新 Topic，使用 Utils.newID() 生成 ID
    const topic_id = newId('topic');
    await this.Topic.create({
      id: topic_id,
      user_id,
      expert_id,
      title: '新对话',
      status: 'active',
      task_id,  // 关联任务ID（如果有）
    });

    logger.info(`StreamController: 创建新对话: ${topic_id}${task_id ? `, 任务: ${task_id}` : ''}`);
    return topic_id;
  }

  /**
   * SSE 订阅 - GET /api/chat/stream
   * 订阅 Expert 的消息流
   */
  async subscribe(ctx) {
    await this._ensureRequestMaintenanceReady();

    const { expert_id } = ctx.query;

    if (!expert_id) {
      ctx.error('缺少必要参数：expert_id');
      return;
    }

    const user_id = ctx.state.session.id;

    // 校验用户是否有权限访问该专家
    const accessCheck = await this.checkExpertAccess(user_id, expert_id);
    if (!accessCheck.allowed) {
      // 统一返回 403，避免专家枚举侧信道
      ctx.error('无权访问该专家', 403);
      return;
    }

    // 从系统配置获取连接数限制
    const connectionLimits = await this.systemSettingService.getConnectionLimits();
    const MAX_CONNECTIONS_PER_USER = connectionLimits.max_per_user;
    const MAX_CONNECTIONS_PER_EXPERT = connectionLimits.max_per_expert;

    // 检查用户连接数
    let userConnectionCount = 0;
    for (const [_, connections] of this.expertConnections) {
      for (const conn of connections) {
        if (conn.user_id === user_id) userConnectionCount++;
      }
    }

    if (userConnectionCount >= MAX_CONNECTIONS_PER_USER) {
      ctx.status = 429;
      ctx.error('连接数超过限制', 429, { code: 'TOO_MANY_CONNECTIONS', max: MAX_CONNECTIONS_PER_USER });
      return;
    }

    // 检查 Expert 连接数
    const expertConnectionCount = this.expertConnections.get(expert_id)?.size || 0;
    if (expertConnectionCount >= MAX_CONNECTIONS_PER_EXPERT) {
      ctx.status = 429;
      ctx.error('Expert 连接数超过限制', 429, { code: 'EXPERT_CONNECTION_LIMIT', max: MAX_CONNECTIONS_PER_EXPERT });
      return;
    }

    // 设置 SSE 响应头
    ctx.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // 重要：设置 ctx.status 让 Koa 知道响应已处理
    ctx.status = 200;

    let connectedLatestMessageId = this._getLatestCursor(expert_id, user_id).latest_message_id;
    if (!connectedLatestMessageId) {
      const latestMessage = await this.Message.findOne({
        where: {
          expert_id,
          user_id,
        },
        order: [['created_at', 'DESC'], ['id', 'DESC']],
        attributes: ['id'],
        raw: true,
      });
      connectedLatestMessageId = latestMessage?.id || null;
      this._updateLatestCursor(expert_id, user_id, connectedLatestMessageId);
    }

    // 发送连接成功事件
    const connectedSequence = this._nextSequence(expert_id, user_id);
    ctx.res.write(`id: ${connectedSequence}\nevent: connected\n`);
    ctx.res.write(`data: ${JSON.stringify({
      status: 'connected',
      expert_id,
      sequence: connectedSequence,
      latest_message_id: connectedLatestMessageId,
    })}\n\n`);

    // 存储连接到 Expert 的连接池
    if (!this.expertConnections.has(expert_id)) {
      this.expertConnections.set(expert_id, new Set());
    }
    
    const connection = { user_id, res: ctx.res };
    this.expertConnections.get(expert_id).add(connection);

    logger.info(`SSE connection established: user=${user_id}, expert=${expert_id}`);

    // 心跳保活 - 5秒间隔，用于快速检测连接状态
    // 同时携带最新消息ID，前端可据此判断是否需要拉取新消息
    const sendHeartbeat = async () => {
      if (ctx.res.writableEnded) {
        clearInterval(heartbeat);
        return;
      }
      
      try {
        let latestMessageId = this._getLatestCursor(expert_id, user_id).latest_message_id;

        if (!latestMessageId) {
          const latestMessage = await this.Message.findOne({
            where: {
              expert_id,
              user_id,
            },
            order: [['created_at', 'DESC'], ['id', 'DESC']],
            attributes: ['id'],
            raw: true,
          });
          latestMessageId = latestMessage?.id || null;
          this._updateLatestCursor(expert_id, user_id, latestMessageId);
        }
        
        const heartbeatData = {
          latest_message_id: latestMessageId,
          latest_sequence: this._getCurrentSequence(expert_id, user_id),
        };
        
        const heartbeatSequence = this._nextSequence(expert_id, user_id);
        ctx.res.write(`id: ${heartbeatSequence}\nevent: heartbeat\ndata: ${JSON.stringify({ sequence: heartbeatSequence, ...heartbeatData })}\n\n`);
      } catch (err) {
        logger.error('Heartbeat error:', err);
        // 即使查询失败也发送心跳，保持连接
        const heartbeatSequence = this._nextSequence(expert_id, user_id);
        ctx.res.write(`id: ${heartbeatSequence}\nevent: heartbeat\ndata: ${JSON.stringify({ sequence: heartbeatSequence, latest_message_id: null, latest_sequence: this._getCurrentSequence(expert_id, user_id) })}\n\n`);
      }
    };
    
    const heartbeat = setInterval(sendHeartbeat, 5000);

    // 清理连接
    const cleanup = () => {
      clearInterval(heartbeat);
      this.expertConnections.get(expert_id)?.delete(connection);
      if (this.expertConnections.get(expert_id)?.size === 0) {
        this.expertConnections.delete(expert_id);
      }
      logger.info(`SSE connection closed: user=${user_id}, expert=${expert_id}`);
    };

    ctx.req.on('close', cleanup);
    ctx.req.on('end', cleanup);
    ctx.res.on('close', cleanup);

    // 重要：不要让函数返回，保持 SSE 连接
    // 返回一个永远不 resolve 的 Promise
    return new Promise(() => {});
  }
}

export default StreamController;
