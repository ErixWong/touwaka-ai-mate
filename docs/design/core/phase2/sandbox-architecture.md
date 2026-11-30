# 沙箱架构设计（执行容器 + 按用户 UID 隔离）

> 创建时间：2026-03-01
> 重写时间：2026-11-30（#1316）
> 状态：**设计定稿（§9 五项取舍已拍板），待实现**。本文取代 2026-03 版「SandboxPool + OpenSandbox 每沙箱一容器」方案——那套按容器粒度做隔离，与「单容器内按用户分家」的形态不兼容，且从未落地。
> 关联：#1316（主单）· #1317（Python 依赖，已修）· #1318（技能台账与磁盘不一致）· #1319（内容出仓与制品化）

---

## 0. 结论先行

**一个专用执行容器 `touwaka-exec`，容器内按用户开 Linux UID 分家。**
touwaka 主程序（`touwaka-mate`）保持现状不动，负责：调度、装配、计量、写内容；执行容器只负责"以某个 uid 跑一段代码并回传结果"。

四条不变量（任何改动不得破坏）：

1. **执行容器里没有平台凭据**：无 `DB_PASSWORD`、无 `JWT_SECRET`、无 LLM key，也不挂 app 源码。
2. **用户之间只共享只读内容**：技能/依赖/字体全部 `ro`；`rw` 只有该用户自己的工作区。
3. **内容不进镜像**：技能、依赖、字体由主程序维护在宿主目录，容器只消费。改内容不需要重建镜像、不需要重开容器。
4. **路径协议不变**：执行容器里挂的是**同一套绝对路径**（`/app/data/...`），因此 `lib/paths.js` 的现有函数、技能里的相对路径、`script_path` 返回值全部照旧。

---

## 1. 为什么不是"每用户一容器"

| 方案 | 隔离强度 | 代价 | 结论 |
|---|---|---|---|
| 每用户一容器 | 最强（PID/NET/挂载全隔离） | 200 用户 = 200 个容器常驻或冷启动；每容器一份解释器与依赖；NAS 单宿主内存吃不住 | **不用**（未来出现外部租户/每人独立端口预览时再启用） |
| 单容器 + 按用户 UID | 文件与进程按 uid 分家；网络与 PID 空间共享 | 需要自研计量/预算/网络策略；共享 PID 空间下 `/proc` 有泄露面 | **采用** |
| 现状（语言层软沙箱） | 无（vm 逃逸 + `child_process` 白名单） | 零成本 | 淘汰：app 以 root 跑且 env 有平台凭据 |

**关于"共享 PID 空间"这条代价，必须写清后果**（它决定 secret 注入通道）：

- `/proc/<pid>/cmdline` **世界可读** ⇒ 任何 secret 都不许进 argv；
- `/proc/<pid>/environ` 只有同 uid 或 root 可读 ⇒ **env 在"按 uid 分家"的前提下是可用的**（这是选择本形态的一个正向理由，不只是妥协）；
- 结论：secret 走 **per-invocation 子进程 env** 或 stdin，且**不许**把别人的 secret 放进容器级共享 env（今天 `lib/skill-loader.js:884-891` 是容器级 `SKILL_<KEY>`，迁移时必须改成按次注入）。

---

## 2. 组件与职责边界

```
┌──────────────────────────────┐        ┌─────────────────────────────────────┐
│ touwaka-mate（app，保持现状）  │        │ touwaka-exec（执行容器）              │
│                              │        │                                     │
│ · 调度 / 装配 / 计量 / 预算    │  内部   │ · exec-agent（HTTP，仅内部网络）      │
│ · 写内容：技能快照、deps-store │ ─────► │ · 按 uid 降权执行（setuid 子进程）    │
│ · 平台 DB / LLM / JWT         │  令牌   │ · 无平台凭据、无 app 源码             │
│ · 驻留技能进程（不移出）        │        │ · rlimit + 网络白名单                 │
└──────────────────────────────┘        └─────────────────────────────────────┘
        │                                            ▲
        └──────────── 宿主目录（同一棵 data 树）────────┘
              ro: skills / deps / fonts / attachments
              rw: work/<userId>（属主 = 该用户 uid）
```

**主程序负责的三件事，都是"写"**（已有代码事实支撑，不是新增概念）：

| 写什么 | 今天谁写 | 证据 |
|---|---|---|
| 技能目录 | `skill.controller.js` | `:1228` `mkdirSync`、`:1322`、`:1341` `writeFileSync` |
| app 目录 | `app-market.service.js` | `:416 installApp()`、`:574 installAppMetadata()`、`:863 uninstallApp()` |
| 依赖 | 容器启动脚本 | 见 #1317；迁移后改由主程序写 `deps-store` |

**驻留技能不搬**：`lib/resident-skill-manager.js` 的 `spawn('node', [fullPath])` 带用户上下文 `{userId, accessToken, expertId, isAdmin}` 且长驻。它以某个用户 uid 跑进执行容器后，"谁能连上它的端口"没有答案。保留在 app 侧，沙箱只承担**一次性执行**。

---

## 3. 挂载表（唯一权威）

执行容器挂的是**同一棵 data 树的子集**，绝对路径与 app 内完全一致 ⇒ 无路径翻译层。

| 宿主路径 | 容器路径 | 模式 | 说明 |
|---|---|---|---|
| `<DATA_BASE_PATH>/skills`（= 快照 `active` 指针解出的目录） | `/app/data/skills` | **ro** | 技能源码；`SKILLS_BASE_PATH` 保持默认，`lib/paths.js:36` 无需改 |
| `<DEPS_STORE>/py/<pyver>` | `/app/deps/py` | **ro** | 注入 `PYTHONPATH`；目录名带解释器版本（原生 wheel 绑 ABI） |
| `<DEPS_STORE>/node` | `/app/deps/node` | **ro** | 注入 `NODE_PATH` |
| `<DATA_BASE_PATH>/fonts` | `/app/data/fonts` | **ro** | `lib/paths.js:45` 默认值即此；技能里的 `FONTS_BASE_PATH/../../fonts` 四条候选路径全部命中 |
| `<DATA_BASE_PATH>/kb-images`、`/attachments` | 同路径 | **ro** | 只读输入（见 §9 待决） |
| `<DATA_BASE_PATH>/work` | `/app/data/work` | **rw** | 每个 `work/<userId>` 属主 = 该用户 uid、权限 `2770` |
| 用户级临时目录 `<DATA_BASE_PATH>/work/<userId>/.tmp` | 同路径，并注入 `TMPDIR` | **rw** | 替代共享 `/tmp`（否则 `tmp` 类库会把别人的临时文件写进同一处） |

**不挂**：`/app`（app 源码）、`/app/.env`、`node_modules`（app 自己的）、`data/touwaka.db`、docker socket。

**宿主侧前置条件**（迁移清单，不是设计假设）：

- `work/<userId>` 从 `root:root 755`（现状实测）改成 `<uid>:2770`；
- app 仍以 root 运行 ⇒ app 读写工作区不受影响（这条使迁移不必同时改 app 的运行身份；见 §9 待决 2）；
- 权限位用 `2770`（setgid）而不是 `2775`：目录内新建文件继承同一个组，避免"文件属主对了、组错了"。

---

## 4. 内容契约：快照与 deps-store

### 4.1 技能快照（照搬 erix-station #946 的机制，不搬它的市场语义）

```
<SKILLS_STORE>/
  snapshots/<contentHash>/...      # 只读内容，按内容哈希命名
  active.json                      # {"version":1,"hash":"<contentHash>"}
```

- **写入**：同目录 `tmp-<rand>` 写完 → `fsync` → `rename` 原子替换 `active.json`。读者永远看到完整的旧版或完整的新版。
- **清单形状恒定**：无技能时是 `{"version":1,"hash":null}`，不是空文件。
- **`active.json` 只换指针**：执行容器挂的是"指针解出的目录"（bind mount 到具体 snapshot），切换后**新执行立刻用新版，正在跑的执行继续用旧版**（它已加载的模块指向旧 inode，天然一致）。
- **版本判据是内容哈希，不是 `updated_at`**：现有缓存键用 `skill.updated_at`（`lib/db.js` 注释"用于缓存键"），但 `source_path` 指向的文件被运维手改而表行不动时，时间戳会漏更新 ⇒ 表时间戳只配当缓存提示，不配当"内容变了"的判据。
- **装配不落盘**：装配谓词就是 `lib/db.js:826 getExpertSkills()` 那一条 SQL（`expert_skills.is_enabled=1 AND skills.is_active=1`）。快照**全局一份**，执行时由 app 传 `allowedSkillIds`；不做"每专家一个技能目录"（那会让快照数 = 专家数 × 内容版本数，且把执行期判断搬到磁盘上）。

### 4.2 deps-store

```
<DEPS_STORE>/
  py/<pyver>/site-packages/...     # pip --target 或 venv 的 site-packages
  node/node_modules/...
  locks/<pyver>.txt, node.txt      # 由清单生成，供对账
```

- **目录名带解释器版本**是硬约束：`sharp` / `ssh2` / `@napi-rs/canvas` / `PyMuPDF` 都是原生件，绑解释器与 C 库版本。升解释器 ⇒ deps 重算，判据就印在目录名上。
- **新容器 libc 定 glibc**（与现基座 `nikolaik/python-nodejs:python3.12-nodejs22-bookworm` 一致）：根 `node_modules` 里 glibc 与 musl 两套 `.node` 都在（`@img/sharp-linux-x64` 与 `sharp-linuxmusl-x64`），换 musl 等于全部重编译。
- **清单来源必须是技能自己声明的**：今天 19 个技能里只有 `compression` 有 `package.json`，另外 8 个技能共 15 个包全是"用了但没声明"（白蹭 app 的根 `node_modules`）。⇒ 迁移前先补 manifest，否则 deps 清单是猜的。反向也要清：根 32 个依赖里 17 个技能不用（`xlsx` 技能其实用 `exceljs`+`hyperformula`；`numpy` 是桩包）。
- **安装动作在维护侧**：可联网、可重试、可失败；产物原子切版本。执行容器侧**只读挂载**，永不 `pip install` / `npm install`。

---

## 5. 执行接口契约

### 5.1 请求（app → exec-agent，仅内部网络 + 短期令牌）

```jsonc
{
  "requestId": "req_...",          // 幂等键
  "userId": "mn...",               // app 侧用户 ID
  "execUser": "u2007",             // 映射表给出的 Linux 用户名（app 维护）
  "cwd": "/app/data/work/mn.../mnabc",   // 绝对路径，必须在 work/<userId> 下
  "kind": "node|python|shell",
  "entry": "/app/data/skills/pdf/index.js",  // 或 code
  "code": null,
  "args": ["..."],                 // 只放非敏感参数
  "stdin": "...",                  // 敏感参数（密码/密钥）走这里
  "env": { "SKILL_UNIFUNCS_API_KEY": "..." },  // 按次注入，绝不容器级
  "timeoutMs": 60000,
  "outputLimitBytes": 1048576,
  "allowedSkillIds": ["..."],      // 装配结果，由 exec-agent 转成只读可见集合
  "network": { "mode": "allowlist|none" }
}
```

### 5.2 响应（形状对齐现状，减少调用方改动）

```jsonc
{
  "success": true,
  "stdout": "...", "stderr": "...", "exitCode": 0,
  "durationMs": 1234, "truncated": false,
  "script_path": "/app/data/skills/pdf/index.js",
  "working_directory": "/app/data/work/mn.../mnabc",
  "resource": { "maxRssBytes": 0, "cpuMs": 0 }
}
```

`script_path` / `working_directory` 与今天 `lib/tool-manager.js` 的返回字段同名同义 ⇒ 上层不需要改消费逻辑。

### 5.3 认证

- 执行容器**不校验用户 JWT**（它没有 `JWT_SECRET`）。它校验的是 app 签发的**短期令牌**（HMAC，TTL ≤ 5min，绑定 `requestId`），密钥只在 app 与 exec-agent 之间共享。
- 反向回调（执行结果要调 app 内部 API）一律走 app 签发的**一次性票据**，不复用用户 token。

---

## 6. 计量、预算、限额

三层，按"能不能机械判定"分工：

| 层 | 手段 | 挡住什么 | 判据 |
|---|---|---|---|
| 单文件 / 内存 / 进程数 | `RLIMIT_FSIZE` / `RLIMIT_AS` / `RLIMIT_NPROC`（`/etc/security/limits.d/*.conf` + PAM，或执行前 `setrlimit`） | 单个大文件、内存炸弹、fork 炸弹 | 已实测：`ulimit -f 100` 后写 20MB 被内核杀；`ulimit -v 200000` 后分配 500MB 报 `MemoryError` |
| 工作区总量 | 主程序定期 `du` 计量 + 预算表 + **执行前预检拒绝** | 长期占用 | `du -sb data` 现 181MB / 12ms ⇒ 计量成本可忽略 |
| 内核配额（per-uid） | `prjquota`/`usrquota` | 精确硬配额 | **押后**：本机 `ext4` 挂载选项无 quota，NAS 文件系统能力未知（见 §9 待决 3） |

**表（需 Eric 批准后才加，按项目红线不得擅改）**：

- `user_storage_usage(user_id, workspace_bytes, cache_bytes, tmp_bytes, measured_at)`
- `user_storage_budget(user_id, bytes, set_by, reason, updated_at)`

**可见性要求**：预算拒绝必须对用户可见（前端明确提示"空间已满"），不能退化成"工具莫名失败"。

---

## 7. 网络

初版**容器级**策略（够用，且是 `open-terminal` 已跑通的形态）：

- 域名白名单（`dnsmasq` 解析白名单 + `ipset` + `iptables OUTPUT`），启动后 drop `CAP_NET_ADMIN`；
- 明确记录非 HTTP 流量口径：UDP/DoT、`git+ssh`（22 端口）、包管理器（pip/npm）是否放行，逐条写清而不是"默认全断"。

per-user 网络隔离是**已知未解**：需要 `iptables -m owner --uid-owner` 或"uid → 出口代理凭据"绑定；纯 `HTTP_PROXY` 只是软边界（进程可以直接不走代理）。⇒ 单列一张单，不在本设计内假装解决。

---

## 8. 失败模式与验收判据

| 判据 | 怎么验 |
|---|---|
| 执行容器里没有平台凭据 | `docker exec touwaka-exec env` 无 `DB_PASSWORD`/`JWT_SECRET`；`curl` 直连 DB 失败 |
| 用户之间读不到对方工作区 | 以 `u2007` 身份 `cat /app/data/work/<别的 userId>/x` → `Permission denied` |
| 技能只读 | 容器内 `touch /app/data/skills/x` → `Read-only file system`；技能执行正常 |
| 改内容不重启即生效 | 改技能 → 切 `active.json` → 下一次执行用新版，容器未重启 |
| 单文件/内存超限 | 写超限文件被内核拒绝；分配超限内存报 `MemoryError`，错误对用户可见 |
| 预算拒绝可见 | 超预算后执行前被拒，前端有明确提示 |
| 现有返回协议不变 | 上层调用方不改代码即拿到 `{stdout, stderr, exitCode, duration, script_path, working_directory}` |

---

## 9. 已定的五项取舍（2026-11-30 拍板）

| # | 问题 | **决定** | 落地要点 |
|---|---|---|---|
| 1 | 技能源码可读面 | **一份全局快照，全体可读** | 装配（能不能调用）仍由 `expert_skills` 管；可读≠可调。等真出现"某技能源码不给全体看"的事实，再上按密级两份（成本 2×，机制不变） |
| 2 | app 是否降权 | **先保持 root**（迁移期不叠加风险） | 工作区权限按 §3 直接 `chown <uid>:2770`；app 以 root 读写不受影响。降权单列，前置是"共享组 + `2775` + `umask 0002`" |
| 3 | NAS per-uid 配额 | **押后** | 先用 §6 的三层组合（rlimit / `du` + 预算表 + 预检拒绝）。押后**不押版本号**，判据是：宿主 `mount` 输出显示 `prjquota`/`usrquota` 或文件系统为 Btrfs 且配额可用 |
| 4 | 平台数据进沙箱方式 | **直接 `ro` 挂**（`kb-images`、`attachments`） | 挂载表按 §3 执行；若将来出现"某类文件不该被用户代码读到"，改成经内部 API 取，判据是那条需求存在 |
| 5 | per-user 网络 | **初版容器级白名单** | 按 §7 落地；per-user 隔离单开一单（`xt_owner --uid-owner` 或 uid→出口代理），**不在本设计内假装解决** |

**记录口径**：以上五项一旦实现，任何改动都要回到本表更新「决定」列并写清触发条件——不允许以"临时放宽"的形式漂移。

---

## 10. 被否决的方案（连同否决理由，避免重走）

| 方案 | 否决理由 |
|---|---|
| **OpenSandbox**（`@alibaba-group/opensandbox`） | 它的强项是 lifecycle / volume / egress / resource limits，但**边界粒度是"沙箱=容器"**；单容器内 per-user 配额与网络身份需自研。与 §1 的形态选择直接冲突 |
| **每用户一容器**（`erix-station` 形态） | 见 §1：NAS 单宿主资源与运维成本不划算 |
| **`open-terminal` 直接用** | 它解决"单容器多用户 workspace"，但：`slim`/`alpine` 镜像**没有多用户模式**；`sanitize_username()` 用 `cleaned[:8]` 截断（touwaka 用户 ID 前 8 位会撞）；家目录为根而 touwaka 用绝对工作区路径；egress 是容器级不是 per-user；其 `SECURITY.md` 明说多用户模式**不是安全边界** |
| **技能烘进镜像** | 违反 §0 不变量 3；erix-station #946 已因同类问题退役 `COPY skills`（`runner/Dockerfile:147-150`）。内容是可变的，镜像只放"换了要重测整个平台"的东西（解释器、系统库、工具链） |
| **技能依赖靠启动时 `pip install`** | 已在 #1317 踩过：产物与标记不同生命周期，重建后永久跳过安装 |
| **用 app 容器自身当沙箱** | app 是 root 且 env 有平台凭据 |
| **语言层软沙箱（现状 `vm` + 路径限制）** | 不是安全边界，且 `child_process` 白名单挡不住真实逃逸 |

---

## 11. 实施顺序（每步都可独立验收）

1. **宿主侧开户器**：`user_id → exec_username → uid` 映射表（禁止 `cleaned[:8]` 式截断）；工作区 `chown` + `2770`。
2. **`touwaka-exec` 镜像**：解释器 + 系统库 + `limits.d`，**不含技能**。
3. **exec-agent**：短期令牌、按 uid 降权、`stdin`/per-invocation env 注入、输出截断、`script_path` 兼容返回。
4. **快照器 + deps-store**（主程序侧）：原子写 + 内容哈希 + `active.json` + 清单恒定形状；先补 15 个未声明依赖的 manifest。
5. **执行路径切换**：`skill-runner` / `tool-manager` 增加 `exec` 后端，保留 `process` 后端可回退（灰度：按用户/按技能开关）。
6. **计量与预算 UI**：`du` 扫描 + 预算表 + 预检拒绝 + 用户自助页 / 管理员页。
7. **网络白名单**：容器级域名白名单 + 非 HTTP 口径落地。
8. **per-user 网络**（独立单，非阻塞）。

前四步不需要改动任何业务调用方；第 5 步才是真正的切换点。
