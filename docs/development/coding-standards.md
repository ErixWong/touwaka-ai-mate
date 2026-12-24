# 编码规范

> **最后更新**: 2026-03-08
> **维护者**: 开发团队

---

## 🔴 铁律：全栈统一 snake_case

从数据库到前端，所有字段名保持一致，**禁止任何形式的字段名转换**。

```
数据库 (snake_case) → 后端 (snake_case) → API (snake_case) → 前端 (snake_case)
```

| 层级 | 命名格式 | 示例 |
|------|---------|------|
| 数据库列名 | snake_case | `expressive_model_id` |
| API 响应 JSON | snake_case | `{ "expressive_model_id": "..." }` |
| 前端 TypeScript | snake_case | `expert.expressive_model_id` |

**唯一允许的转换**：类型转换（如 BIT → boolean），但字段名不变。

---

## 🔴 铁律：响应格式统一

### 后端响应格式

**必须使用 `ctx.success()` 包装响应数据**：

```javascript
// ✅ 正确 - 使用 ctx.success()
ctx.success({ items: [], total: 0 });
// 返回: { code: 200, message: 'success', data: { items: [], total: 0 } }

// ❌ 错误 - 直接赋值 ctx.body
ctx.body = { items: [], total: 0 };
// 返回: { items: [], total: 0 } - 缺少 data 包装层
```

**原因**：前端 `apiRequest` 期望 `response.data.data` 格式：

```typescript
// frontend/src/api/client.ts
export async function apiRequest<T>(
  request: Promise<{ data: { data: T } }>
): Promise<T> {
  const response = await request;
  return response.data.data;  // 期望 data 包装层
}
```

### 分页响应格式

使用 `buildPaginatedResponse()` 构建分页响应：

```javascript
import { buildPaginatedResponse } from '../../lib/query-builder.js';

// ✅ 正确 - 包装在 ctx.success() 中
ctx.success(buildPaginatedResponse(rows, count, pagination));
// 返回: { code: 200, message: 'success', data: { items: [...], pagination: {...} } }

// ❌ 错误 - 直接赋值 ctx.body
ctx.body = buildPaginatedResponse(rows, count, pagination);
```

**响应结构**：

```javascript
{
  code: 200,
  message: 'success',
  data: {
    items: [...],
    pagination: {
      page: 1,
      size: 10,
      total: 100,
      pages: 10,
      has_next: true,
      has_prev: false
    }
  }
}
```

### 前端处理

```typescript
// 前端 store 中提取 items
const response = await knowledgeBaseApi.getArticles(kbId);
articles.value = response.items || [];  // response 已经是 data 内的对象
```

---

## ⚠️ 强制：主键 ID 用 `lib/id.js` 的 `newId(kind)`

所有**新写**的数据库主键必须用 `lib/id.js` 的 `newId(kind)` 生成，**禁止**自增 ID，也**禁止**再直接
调 `Utils.newID(length)` 造主键（`Utils.newID` 现只保留给非落库的内存 id / 令牌 / SSE 占位等，见工单 #1326）：

```javascript
import { newId } from '../lib/id.js';   // 命名导出；app 子目录里相对路径深度不同，按实际层级写

const id = newId('user');        // => usr_<20 字符主体>
const runId = newId('app_tick_run'); // => tkr_<20 字符主体>
```

规则：

- **未登记的 kind 会抛**：`newId('no_such_kind')` 抛 `TypeError`（消息含「前缀未登记」），不猜、不退回无前缀。
  新表要先在 `lib/id.js` 的 `ID_PREFIXES` 加一行。
- **主键列一律 `VARCHAR(32)`**：形状是 `<前缀>_<20 字符主体>`（主体 = 31 进制时间戳 9 + 工位 1 + 同刻计数 10，
  去掉 `0/o/1/i/l`，字典序 = 生成序）。前缀 + `_` + 20 装不进 32 时生成器当场抛，不交给数据库截断。
- **工位 `TOUWAKA_ID_SLOT`**：主体第一位是工位数字，缺省 0。本仓**没有** advisory lock 独占工位，
  **多实例部署必须逐实例显式给不同的 `TOUWAKA_ID_SLOT`**（0..30），否则同毫秒可能撞主键。
- **业务 id ≠ 主键**：`tasks.task_id` 是 12 位小写业务码、`note_record.record_version` 是 LWW 令牌，
  都不是主键，也不走 `newId(kind)`，别把它们当主键生成点切。
- **唯一前缀账**：全部前缀见 `docs/design/data-model.md` §ID 前缀登记（指向 `lib/id.js` 的 `ID_PREFIXES`，本仓只此一份）。
- id **不承担业务排序**（排序键另设时间列 / 显式 seq），「有序」只服务写入局部性与排查可读。

---

## ⚠️ 强制：GET/POST 双请求支持

对于需要支持复杂查询的列表接口，应同时支持 GET 和 POST 请求：

```javascript
// 路由定义
router.get('/:kb_id/articles', authenticate(), controller.queryArticles);
router.post('/:kb_id/articles/query', authenticate(), controller.queryArticles);

// Controller 实现
async queryArticles(ctx) {
  // 支持 GET (ctx.query) 和 POST (ctx.request.body)
  const queryParams = ctx.method === 'GET' ? ctx.query : ctx.request.body;
  const queryRequest = queryParams || {};
  // ...
}
```

---

## 数据库方法

| 方法 | 用途 | 返回值 |
|------|------|--------|
| `query()` | SELECT | 结果数组 |
| `execute()` | UPDATE/DELETE | `{ affectedRows }` |
| `getOne()` | 单条查询 | 对象或 null |

---

## 路由 this 绑定

```javascript
// ✅ 正确
router.get('/', (ctx) => controller.list(ctx));
router.get('/', controller.list.bind(controller));

// ❌ 错误 - this 丢失
router.get('/', controller.list);
```

---

## REST 路由规范

| 操作 | 方法 | URL |
|------|------|-----|
| 列表 | GET | `/api/resources` |
| 详情 | GET | `/api/resources/:id` |
| 创建 | POST | `/api/resources` |
| 更新 | PUT | `/api/resources/:id` |
| 删除 | DELETE | `/api/resources/:id` |
| 复杂查询 | POST | `/api/resources/query` |

---

## 🔴 铁律：AI Provider 调用统一

### 能力客户端

所有 AI Provider 调用必须走统一能力客户端，禁止业务层直接拼 provider URL：

| 能力 | 统一入口 |
|------|----------|
| LLM Chat | `LLMClient` / `InternalLLMService` |
| Embedding | `EmbeddingClient` |
| ASR | `ASRClient`（接口骨架已定义） |
| TTS | `TTSClient`（接口骨架已定义） |

### URL 归一化

所有 provider `base_url` 必须通过 `lib/llm-url-utils.js` 的 `normalizeBaseUrl()` 处理，禁止自写协议补全。

### 配置来源

模型配置必须通过 `db.getModelConfig()` 或 `modelRegistry` 获取完整配置（含 provider JOIN），禁止直接读 `ai_model` 裸数据用于 LLM 调用。

### 默认模型选择

默认模型选择统一走 `modelRegistry`，禁止业务模块自行查表排序。

详见: `docs/development/llm-call-standards.md`

---

## 相关文档

- [代码审计清单](./code-review-checklist.md) - 提交 PR 前的检查清单
- [API 参考](./api-reference.md) - API 设计规范
- [核心模块](./core-modules.md) - 后端核心模块说明
