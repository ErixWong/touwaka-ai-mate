# Touwaka Mate 视觉设计规范（DESIGN.md）

> 适用范围：`frontend/`（Vue 3 + TypeScript + Vite + Element Plus）。
> 本文是**视觉/交互**规范；架构与数据模型设计见 `docs/design/`（两回事，别混）。
> 内容以当前代码事实为准（抽取自 `frontend/src`），与代码冲突时以代码为准并顺手改本文。
> 另注：`frontend/vite.config.ts` 把 `../apps/**/frontend/components` 也纳入组件自动注册；那些 app 前端组件只用 `--el-*` 变量，不用 §2 的项目 token。

---

## 1. 设计原则

1. **优先复用 Element Plus**：已有 Element Plus 组件可覆盖的场景，优先复用，不重复造轮子。操作按钮、图标、按钮组默认用原生 `el-button` / `el-button-group` / `@element-plus/icons-vue`，**禁止手搓内联 SVG 或自定义按钮皮肤**替代原生组件（除非有明确设计需求与视觉稿支撑）。**注意**：这也是「新代码怎么写」的约定，不是现状——`frontend/src` 目前仍有 30 处 `<svg>` 分布在 14 个文件（含业务组件）。
2. **用户可见文本一律走 i18n**：`frontend/src/i18n/locales/zh-CN.ts` / `en-US.ts`，不要在模板里写死中文。
3. **字段名全程 snake_case**：前端不私自做 snake_case ↔ camelCase 转换（见根 `AGENTS.md` §2.2 / §5.3）。
4. **颜色走 CSS 变量**：主题由 `frontend/src/App.vue` 的 `:root` 变量驱动（含 `[data-theme="dark"]` 暗色变量），新样式用 `var(--token, #fallback)`，不要裸写 hex。**注意**：当前组件里仍大量硬编码 hex、且另有一族未定义的 CSS 变量（见 §8）——本节是「新代码怎么写的约定」，不是对现状的描述。
5. **品牌可配置**：应用名与 logo 图标来自运行时配置（`/branding` → `stores/systemSettings.ts`），不要在前端写死。

---

## 2. 颜色（Design Tokens）

定义位置：`frontend/src/App.vue`（全局 `:root`，共 31 个 token）。用法：`var(--primary-color)` 或带 fallback 的 `var(--primary-color, #2196f3)`。

实测使用频次（`frontend/src` 全文 grep `var(--x`）：`--border-color` 204、`--text-secondary` 191、`--primary-color` 149、`--text-primary` 122、`--hover-bg` 47、`--bg-secondary` 42、`--secondary-bg` 39、`--text-tertiary` 38、`--card-bg` 36、`--primary-light` 20、`--error-color` 16、`--primary-hover` 14、`--border-light` 13、`--bg-tertiary` 11、`--success-color` 7、`--bg-primary` 5、`--sidebar-bg` 5、`--main-bg` 3、`--warning-color` 3、`--danger-color` 2、`--header-bg` 1、`--radius-md` 1；`--primary-color-dark` / `--danger-color-dark` / `--radius-sm` / `--radius-lg` / `--spacing-*` 五个都是 **0 次**。

> ⚠️ **未定义变量族**（只靠 fallback 生效，不要新增）：全仓共 **58 个** `var(--x)` 引用的名字在 `frontend/src` 里**没有任何定义**（`--el-*` 除外）。高频的有：`--color-text-secondary`（32）、`--color-bg-secondary`（24）、`--color-primary`（18）、`--code-bg`（17）、`--input-bg`（13）、`--color-text-primary`（13）、`--color-bg-primary`（12）、`--text-hint`（7）、`--error-bg`（7）、`--color-text-tertiary`（7）、`--primary-color-light`（6）、`--primary-bg` / `--message-bg` / `--dialog-bg` / `--color-danger` / `--code-color`（各 4）、`--color-primary-dark` / `--bg-hover` / `--avatar-bg` / `--table-row-alt-bg` / `--table-header-bg` / `--blockquote-bg`（各 3）……。另有 `--color-border`（43 次）只在**未被任何入口 import 的** `assets/base.css`（`:30`/`:45`）里有定义，同样等于未生效。

### 2.1 主色

| Token | 值 | 用途 |
|---|---|---|
| `--primary-color` | `#2196f3` | 主操作、激活态 |
| `--primary-color-dark` | `#1976d2` | 主色深 |
| `--primary-hover` | `#1976d2` | 主色悬停 |
| `--primary-light` | `#e3f2fd` | 主色浅底（如导航激活底色） |

### 2.2 背景

| Token | 值 |
|---|---|
| `--main-bg` | `#f5f5f5` |
| `--bg-primary` | `#ffffff` |
| `--bg-secondary` | `#f5f5f5` |
| `--bg-tertiary` | `#e8e8e8` |
| `--card-bg` | `#ffffff` |
| `--header-bg` | `#ffffff` |
| `--sidebar-bg` | `#ffffff` |
| `--secondary-bg` | `#f5f5f5` |
| `--hover-bg` | `#e8e8e8` |

### 2.3 文字与边框

| Token | 值 | 用途 |
|---|---|---|
| `--text-primary` | `#333333` | 正文/标题 |
| `--text-secondary` | `#666666` | 次要文字 |
| `--text-tertiary` | `#999999` | 辅助/占位 |
| `--border-color` | `#e0e0e0` | 常规边框 |
| `--border-light` | `#eeeeee` | 浅边框 |

### 2.4 状态色

| Token | 值 |
|---|---|
| `--success-color` | `#4caf50` |
| `--warning-color` | `#ff9800` |
| `--danger-color` | `#f44336` |
| `--danger-color-dark` | `#d32f2f` |
| `--error-color` | `#f44336` |

### 2.5 暗色主题（`[data-theme="dark"]`，定义在 `App.vue`）

`--main-bg #1a1a2e`、`--bg-primary #16213e`、`--bg-secondary #0f3460`、`--bg-tertiary #1f4068`、`--card-bg #16213e`、`--header-bg #0f3460`、`--sidebar-bg #16213e`、`--secondary-bg #0f3460`、`--hover-bg #1f4068`；`--text-primary #e8e8e8`、`--text-secondary #a0a0a0`、`--text-tertiary #666666`；`--border-color #1f4068`、`--border-light #16213e`；`--danger-color #f44336`、`--danger-color-dark #d32f2f`。

> ⚠️ 现状（2027-01）：变量已定义，但仓内**没有**给 `document.documentElement` 设置 `data-theme` 的代码（`stores/user.ts` 的 `changeTheme` 只保存偏好）——暗色主题目前不生效。要做需先接线（并在 `App.vue` 补全未覆盖的 token）。

---

## 3. 字体与排版

- 基础字体栈（`App.vue` 的 `body`）：`-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`
- 基础字号 `14px`，行高 `1.5`，`body { margin: 0 }`，`* { box-sizing: border-box }`
- 常用字号（按组件实际使用频次）：
  - 正文/表单：`13px`（最多）、`14px`
  - 辅助/标签/说明：`12px`，极小 `11px`
  - 小标题：`16px`、`18px`
  - 页面标题：`18px`、`20px`；特大标题：`24px`
  - 大数字/空态图标：`28px`、`48px`
  - 零星使用：`15px`（21 次）、`10px`（11 次）

约定（与上表一一对应）：正文 ≥ 13px；≤ 12px 只用于辅助信息（`11px` / `10px` 属极小辅助文字）；页面标题 18–20px；特大标题 24px；大数字 28px；空态图标 48px。

---

## 4. 间距与圆角

| Token | 值 |
|---|---|
| `--spacing-xs` | `4px` |
| `--spacing-sm` | `8px` |
| `--spacing-md` | `16px` |
| `--spacing-lg` | `24px` |
| `--spacing-xl` | `32px` |

| Token | 值 |
|---|---|
| `--radius-sm` | `6px` |
| `--radius-md` | `8px` |
| `--radius-lg` | `12px` |

实测圆角出现次数（按 `border-radius:` 声明**首值**统计，含 `12px 12px 0 0`、`10px 0 0 10px` 这类多值写法，各 1 处；`border-radius: 50%` 另有 33 处）：`6px`(119) > `8px`(116) > `4px`(76) > `12px`(37) > `10px`(18) > `3px`(15) > `16px`(8) > `999px`(6)。token 只覆盖 6/8/12 三档，且 `--radius-sm` / `--radius-lg` 实测 0 次、`--radius-md` 1 次；`--spacing-*` 五个 token 实测 0 次使用——**实际代码以硬编码 px 为主**，新代码按 §1 约定优先用 token。

---

## 5. 布局与结构

- 主框架 `frontend/src/layouts/MainLayout.vue`：纵向 flex，`height: 100vh; width: 100vw; overflow: hidden`；`.layout-body` 横向 flex；`.main-content { flex: 1; overflow-y: auto; background: var(--main-bg) }`。
- 顶栏 `frontend/src/components/AppHeader.vue`：高 `56px`，左右 padding `0 16px`，`background: var(--header-bg)`，`border-bottom: 1px solid var(--border-color)`，`position: sticky; top: 0; z-index: 50`。
  - logo：`gap: 8px`；`.logo-icon` 24px（emoji 字符）；`.logo-text` 18px / 600。
  - 导航项 `.nav-link`：`padding: 8px 16px`、`gap: 6px`、`border-radius: 8px`、`color: var(--text-secondary)`；hover 底色 `--hover-bg`、文字 `--text-primary`；激活态底色 `--primary-light`。
- 滚动条：`::-webkit-scrollbar` 宽/高 `6px`；thumb `rgba(0,0,0,.2)`，hover `rgba(0,0,0,.3)`，圆角 `3px`；track 透明。
- 动效：交互元素过渡 `0.2s`；全局 `@keyframes fadeIn`（`0.3s ease-out`）与 `slideIn`（`translateY(10px)` + 淡入）。
- 响应式：全局层面只有 `index.html` 的 `viewport` meta；断点在**各组件 scoped 内自处理**（`frontend/src` 共 30 处 `@media`，分布在 18 个 `.vue`，`max-width: 768px` 为主流 14 处，如 `AppHeader.vue:378` 隐藏 `.logo-text`/`.nav-text`），**没有**统一断点体系。

---

## 6. 组件使用约定

- Element Plus 使用面（实测频次）：`el-button`（375）、`el-form-item`（209）、`el-input`（185）、`el-option`（136）、`el-table-column`（111）、`el-select`（70）、`el-tag`（69）、`el-input-number`（64）、`el-icon`（40）、`el-checkbox`（29）、`el-dialog`（28）、`el-form`（27）、`el-col`（23）、`el-tab-pane`（21）、`el-switch`（21）。
- 图标：用 `@element-plus/icons-vue`（`<el-icon>`），不要手写内联 SVG 代替原生图标。
- 按钮语义：主操作 `type="primary"`；危险操作 `type="danger"`；次要/取消用默认按钮。
- 自定义通用组件优先复用：`components/common/Toast.vue`（全局挂在 `App.vue`）、`components/Pagination.vue`、`components/ModelSelector.vue`、`components/panel/*` 等。
- 页面/组件样式用 `<style scoped>`（共 104 个）；全局非 scoped 样式目前只有 `App.vue`（另有未路由的 Vue 脚手架遗留 `views/AboutView.vue` 也带一个非 scoped `<style>`，不要照抄）。

---

## 7. 品牌（Branding）

- 运行时配置：`GET /branding` → `branding.app_name` / `branding.logo_icon`（`frontend/src/stores/systemSettings.ts` 的 `loadBranding()`；默认值在 `frontend/src/utils/branding.ts`：`DEFAULT_BRANDING_APP_NAME = 'Touwaka Mate'`、`DEFAULT_BRANDING_LOGO_ICON = '🤖'`，`getDisplayableLogoIcon` 会拒绝 `http(s)://` 与长度 > 10 的值并回退默认）。
- 渲染位置：`AppHeader.vue`（`.logo-icon` / `.logo-text`）、`LoginView.vue` / `RegisterView.vue`（`brandingAppName` / `brandingLogoIcon`）、`router/index.ts` 的 `document.title = to.meta.title ? \`${title} - ${appName}\` : appName`。`index.html` 的静态 `<title>Touwaka Mate</title>` 只是首屏占位（路由就绪后被覆盖）。
- 约定：不要在组件里写死应用名/logo 图标。

---

## 8. 已知遗留（不要照抄）

- `frontend/src/assets/base.css` 与 `main.css` 是 Vue 脚手架遗留（`--vt-c-*`、`#app { max-width: 1280px }` 等），**未被任何入口 import**（`main.ts` 只 import 了 Element Plus 的 `message` 与 `message-box` 样式）——新代码不要引用。`views/AboutView.vue`、`components/HelloWorld.vue`、`components/TheWelcome.vue` 也是全仓无引用的脚手架遗留（`TheWelcome.vue` 引用的 `components/WelcomeItem.vue` 与 `components/icons/*` 5 个内联 SVG 随它一起闲置）。
- **token 大量未被使用**：`--spacing-*`（5 个）0 次、`--radius-sm`/`--radius-lg` 0 次、`--radius-md` 1 次、`--primary-color-dark`/`--danger-color-dark` 0 次——组件实际以硬编码 px/hex 为主（见 §2 / §4 频次）。
- **未定义的 CSS 变量族**（见 §2 前言）：全仓共 58 个 `var(--x)` 名字无任何定义（`--el-*` 除外），只靠 `var(--x, fallback)` 生效；`--color-border`（43 次）只在未被 import 的 `assets/base.css` 里有定义。新代码不要再用这种名字。
- Element Plus 主色**未覆盖**（全仓无 `--el-color-primary` 定义），组件里直接写 `var(--el-color-primary)` 的地方（21 处）会拿到 Element Plus 默认主色 `#409eff`，与项目 `--primary-color #2196f3` 不一致。
- 组件内硬编码 hex 仍很多（`#666` 198 次、`#e0e0e0` 194 次、`#2196f3` 144 次、`#333` 138 次、`#fff` 102 次、`#f5f5f5` 83 次……），多数写成 `var(--x, #fallback)`——新代码应直接使用变量（fallback 可留）。
