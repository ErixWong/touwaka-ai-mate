# Touwaka Mate 视觉设计规范（DESIGN.md）

> 适用范围：`frontend/`（Vue 3 + TypeScript + Vite + Element Plus）。
> 本文是**视觉/交互**规范；架构与数据模型设计见 `docs/design/`（两回事，别混）。
> 内容以当前代码事实为准（抽取自 `frontend/src`），与代码冲突时以代码为准并顺手改本文。

---

## 1. 设计原则

1. **优先复用 Element Plus**：已有 Element Plus 组件可覆盖的场景，优先复用，不重复造轮子。操作按钮、图标、按钮组默认用原生 `el-button` / `el-button-group` / `@element-plus/icons-vue`，**禁止手搓内联 SVG 或自定义按钮皮肤**替代原生组件（除非有明确设计需求与视觉稿支撑）。
2. **用户可见文本一律走 i18n**：`frontend/src/i18n/locales/zh-CN.ts` / `en-US.ts`，不要在模板里写死中文。
3. **字段名全程 snake_case**：前端不私自做 snake_case ↔ camelCase 转换（见根 `AGENTS.md` §2.2 / §5.3）。
4. **颜色走 CSS 变量**：主题由 `frontend/src/App.vue` 的 `:root` 变量驱动（含 `[data-theme="dark"]` 暗色变量），新样式用 `var(--token, #fallback)`，不要裸写 hex。
5. **品牌可配置**：应用名与 logo 图标来自运行时配置（`/branding` → `stores/systemSettings.ts`），不要在前端写死。

---

## 2. 颜色（Design Tokens）

定义位置：`frontend/src/App.vue`（全局 `:root`）。用法：`var(--primary-color)` 或带 fallback 的 `var(--primary-color, #2196f3)`。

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
  - 页面标题/大标题：`20px`、`24px`
  - 大数字/空态图标：`28px`、`48px`

约定：正文 ≥ 13px；≤ 12px 只用于辅助信息；页面标题 18–20px。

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

实测常用圆角：`4px` / `6px` / `8px` / `12px`，胶囊 `999px`；大圆角（`16px`）少用。

---

## 5. 布局与结构

- 主框架 `frontend/src/layouts/MainLayout.vue`：纵向 flex，`height: 100vh; width: 100vw; overflow: hidden`；`.layout-body` 横向 flex；`.main-content { flex: 1; overflow-y: auto; background: var(--main-bg) }`。
- 顶栏 `frontend/src/components/AppHeader.vue`：高 `56px`，左右 padding `0 16px`，`background: var(--header-bg)`，`border-bottom: 1px solid var(--border-color)`，`position: sticky; top: 0; z-index: 50`。
  - logo：`gap: 8px`；`.logo-icon` 24px（emoji 字符）；`.logo-text` 18px / 600。
  - 导航项 `.nav-link`：`padding: 8px 16px`、`gap: 6px`、`border-radius: 8px`、`color: var(--text-secondary)`；hover 底色 `--hover-bg`、文字 `--text-primary`；激活态底色 `--primary-light`。
- 滚动条：`::-webkit-scrollbar` 宽/高 `6px`；thumb `rgba(0,0,0,.2)`，hover `rgba(0,0,0,.3)`，圆角 `3px`；track 透明。
- 动效：交互元素过渡 `0.2s`；全局 `@keyframes fadeIn`（`0.3s ease-out`）与 `slideIn`（`translateY(10px)` + 淡入）。
- 响应式：仅 `index.html` 的 `viewport` meta；**没有**统一断点体系，各组件 scoped 自处理。

---

## 6. 组件使用约定

- Element Plus 使用面（实测频次）：`el-button`（375）、`el-form-item`（209）、`el-input`（185）、`el-option`（136）、`el-table-column`（111）、`el-select`（70）、`el-tag`（69）、`el-input-number`（64）、`el-icon`（40）、`el-checkbox`（29）、`el-dialog`（28）、`el-form`（27）、`el-col`（23）、`el-tab-pane`（21）、`el-switch`（21）。
- 图标：用 `@element-plus/icons-vue`（`<el-icon>`），不要手写内联 SVG 代替原生图标。
- 按钮语义：主操作 `type="primary"`；危险操作 `type="danger"`；次要/取消用默认按钮。
- 自定义通用组件优先复用：`components/common/Toast.vue`（全局挂在 `App.vue`）、`components/Pagination.vue`、`components/ModelSelector.vue`、`components/panel/*` 等。
- 页面/组件样式用 `<style scoped>`；全局样式只放在 `App.vue`。

---

## 7. 品牌（Branding）

- 运行时配置：`GET /branding` → `branding.app_name` / `branding.logo_icon`（`frontend/src/stores/systemSettings.ts` 的 `loadBranding()`，默认 `app_name: 'Touwaka Mate'`，`logo_icon: '🤖'`）。
- 渲染位置：`AppHeader.vue` 的 `.logo-icon` / `.logo-text`；`index.html` 的 `<title>Touwaka Mate</title>` 与 `meta description`。
- 约定：不要在组件里写死应用名/logo 图标。

---

## 8. 已知遗留（不要照抄）

- `frontend/src/assets/base.css` 与 `main.css` 是 Vue 脚手架遗留（`--vt-c-*`、`#app { max-width: 1280px }` 等），**未被任何入口 import**（`main.ts` 只 import 了 Element Plus 的 message 样式）——新代码不要引用。
- Element Plus 主色**未覆盖**（全仓无 `--el-color-primary` 定义），组件里直接写 `var(--el-color-primary)` 的地方会拿到 Element Plus 默认主色 `#409eff`，与项目 `--primary-color #2196f3` 不一致。
- 组件内硬编码 hex 仍很多（`#666` 198 次、`#e0e0e0` 194 次、`#2196f3` 144 次、`#333` 138 次、`#fff` 102 次、`#f5f5f5` 83 次……），多数写成 `var(--x, #fallback)`——新代码应直接使用变量（fallback 可留）。
