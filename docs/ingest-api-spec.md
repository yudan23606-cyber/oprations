# 数据回传接口方案（网站 → 运营平台）

> 状态：**M1 已实现并自测通过**（平台侧）。剩下的是你网站侧的接入 + 公网 HTTPS 部署。目标是让你自己的网站把「内容发布后的真实数据」自动回传给运营平台，替代手动录入。
> 范围：**只覆盖你自己的网站数据**。各社交平台（小红书/抖音等）的内容效果不在此接口内——平台对个人号不开放数据，只能用「平台后台导出 CSV → 导入」补，见第 9 节。

## 0. 一句话原理

你的网站在「有人访问 / 提交表单 / 下单」时，用一把**接口密钥**调用运营平台的 `POST /api/ingest/...`，把数据推过来。运营平台把它存成「数据快照 / 客户线索」，数据复盘直接用这些真实数据，你不用再手填。

回传的四类数据（你已确认）：访问量/PV、表单线索、下单/成交量、收入金额。

## 1. 认证：项目接口密钥（Ingest Key）

机器对机器的凭证，和「用户登录 token」完全分开。

- **一个项目一把（可多把）密钥**。密钥只属于这个项目，网站不需要知道 projectId，也无法跨项目写数据。
- **生成**：超级管理员在项目里点「生成接口密钥」→ 平台返回一次性明文，形如 `ik_live_9f3c…`，**只显示这一次**。数据库只存它的 scrypt 哈希（复用现有 `hashPassword`/`verifyPassword`），加一个 `prefix`（前 10 位）用于列表里区分是哪把。
- **使用**：网站请求带请求头 `X-Ingest-Key: ik_live_9f3c…`。
- **校验**：平台遍历该密钥前缀命中的记录、`verifyPassword` 比对哈希；失败返回 `401`，不透露项目是否存在。
- **吊销/轮换**：可再生成（可选：旧的立即失效）或直接删除。命中时更新 `lastUsedAt`。
- **安全红线**：明文密钥不进 git、不写日志（日志里只出现 `prefix`）；只能放在你**网站的后端**，**绝不能出现在前端页面/JS**（否则任何人 F12 就拿到了）。

### 密钥数据结构（新增表 `ingestKeys`）

```
{
  id: "ik_...",            // 内部 id
  projectId: "project_...",
  name: "官网生产环境",     // 便于识别
  prefix: "ik_live_9f",    // 展示用
  keyHash: "scrypt$...",   // 只存哈希
  status: "启用",          // 启用 / 已吊销
  lastUsedAt: null,
  createdAt: "..."
}
```

## 2. 数据模型（复用 + 扩展，不新增复盘逻辑）

复用现有的 `metricSnapshots` 存聚合指标、`leads` 存单条线索。**复盘（`buildRetroInput`）已经在吃 `metricSnapshots`，所以回传的数据会自动进入复盘，基本不用改复盘代码。**

### 2.1 扩展 `metricSnapshots.metrics` 字段

| 字段 | 含义 | 现状 |
|---|---|---|
| views | 曝光/浏览 | 已有 |
| likes / comments | 点赞/评论 | 已有 |
| leads | 当天线索数（聚合） | 已有 |
| **visits** | 网站访问 / 独立访客 UV | 新增 |
| **pv** | 页面浏览量 | 新增 |
| **orders** | 下单 / 成交量 | 新增 |
| **revenue** | 收入金额（单位：元） | 新增 |

- `source` 增加取值 `"官网"`（区分是网站数据还是社交平台数据）。
- 可选 `contentRef`：关联到某条已发布内容（`contentId` 或网站侧的外部标识），用于「按内容看效果」。v1 可以先不填。
- `normalizeDatabase` 里给老快照的新字段补默认 0，保证前端不报错。

## 3. 端点设计

所有 `/api/ingest/*` 端点：**走接口密钥，不走用户登录 token**；**项目从密钥推断**（不在路径里暴露 projectId）。

### 3.1 回传聚合指标

```
POST /api/ingest/metrics
Header: X-Ingest-Key: ik_live_9f3c…
Content-Type: application/json

{
  "date": "2026-07-06",     // 缺省=服务器当天
  "source": "官网",          // 缺省"官网"
  "visits": 1200,
  "pv": 3400,
  "leads": 18,
  "orders": 5,
  "revenue": 4200,
  "contentRef": "content_..."  // 可选，关联已发布内容
}
```

- **幂等 upsert**：按 `(projectId, date, source, contentRef)` 覆盖同一条。→ 网站可以每小时重发「当天累计值」，不会产生重复快照。
- 返回 `201 { "ok": true, "id": "metric_..." }`。
- 可选批量：`body` 允许是数组，一次回传多天/多内容（≤100 条）。

### 3.2 回传单条线索

```
POST /api/ingest/leads
Header: X-Ingest-Key: ik_live_9f3c…

{
  "demand": "想咨询XX服务",    // 必填
  "contact": "微信/手机",
  "sourcePlatform": "官网表单",
  "leadType": "个人",         // 个人 / 渠道…
  "notes": "来自落地页A",
  "externalId": "form_123"    // 可选，去重用
}
```

- 创建一条 `lead`，`status="新线索"`，直接进入「客户线索」转化漏斗。
- `externalId` 去重：同一个 externalId 不重复建（网站重试安全）。
- 返回 `201 { "ok": true, "id": "lead_..." }`。

### 3.3 密钥管理端点（超级管理员，走登录 token）

```
POST   /api/projects/:id/ingest-keys        生成（返回一次性明文）
GET    /api/projects/:id/ingest-keys        列表（只返回 prefix/name/状态/lastUsedAt）
DELETE /api/projects/:id/ingest-keys/:keyId 吊销
```

## 4. 幂等与容错

- 指标按 `date+source+contentRef` upsert；线索按 `externalId` 去重 → 网站可以放心重试。
- 缺字段给默认 0；`date` 缺省用服务器当天。
- 复用现有 body 大小限制（413）；批量单次 ≤100 条。
- 校验失败 `400`（字段问题）/ `401`（密钥问题），返回信息不泄露内部细节。

## 5. 安全清单

- 密钥 scrypt 哈希存储，明文只显示一次，不进 git、不写日志（只记 prefix）。
- ingest 端点**最小权限**：只能写 metrics/leads，不能读、不能改其他数据。
- **不给 ingest 端点开放浏览器 CORS**——它是「服务器到服务器」调用，密钥只在网站后端。前端 JS 一律不碰密钥。
- 建议整站 HTTPS。
- （v2 可选）每密钥简单速率限制。

## 6. 你的网站侧接入（示例，贴到网站后端）

密钥放网站后端的环境变量 `OPS_INGEST_KEY`，不要写死、不要进前端。

回传当天指标（比如每小时跑一次定时任务）：

```js
await fetch("https://<运营平台域名>/api/ingest/metrics", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-Ingest-Key": process.env.OPS_INGEST_KEY
  },
  body: JSON.stringify({
    date: "2026-07-06", source: "官网",
    visits: 1200, pv: 3400, orders: 5, revenue: 4200
  })
});
```

表单提交时回传一条线索：

```js
await fetch("https://<运营平台域名>/api/ingest/leads", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-Ingest-Key": process.env.OPS_INGEST_KEY
  },
  body: JSON.stringify({
    demand: "咨询XX服务", contact: "13800000000",
    sourcePlatform: "官网表单", externalId: "form_123"
  })
});
```

## 7. 平台侧改动清单（实现时的工作量）

- `server/db.js`：新增 `ingestKeys` 表；`metricSnapshots.metrics` 新字段 normalize（补默认 0）。
- 新增密钥校验（复用 `verifyPassword`）+ `POST /api/ingest/metrics`、`POST /api/ingest/leads` 两个端点（建议单独放 `server/ingest.js`）。
- `server/index.js`：挂载 `/api/ingest/*` 路由（密钥认证，不走用户 token）；项目密钥管理端点（超级管理员）。
- 前端：项目空间/系统设置里加「接口密钥」管理（生成→一次性展示→吊销）；数据复盘页把自动回传的数据标注出来（和手动录入区分）。
- 复盘逻辑：`buildRetroInput` 已经在读 `metricSnapshots`，**几乎不用改**。

## 8. 各平台内容效果（你的「第一件事」）——单独说明

不在本接口范围内，因为数据在小红书/抖音手里、对个人号不开放。可选补法：

- **CSV 导入**（从平台创作者后台/数据中心导出表格 → 上传解析成数据快照）——最现实、不碰爬虫红线。
- 企业号 + 官方开放平台 API（巨量引擎、微信公众平台等）——需要企业资质、审核、开发对接，较重。

建议顺序：先做本方案（网站回传），平台效果用 CSV 导入补。

## 9. 里程碑

- **M1（核心）**：✅ 已实现——接口密钥机制（scrypt 哈希、明文只显示一次）+ `/api/ingest/metrics`（幂等 upsert）+ `/api/ingest/leads`（externalId 去重）+ 项目空间「数据接口」tab 的密钥生成/列表/吊销 + 数据复盘表格展示回传数据。
- **M2（可选）**：批量回传、按内容维度看效果、每密钥速率限制。
- **M3（可选）**：各平台 CSV 导入。

## 10. 待你/开发确认的点

1. 运营平台最终部署的**公网域名 + HTTPS**（网站要能访问到它）。
2. 网站用什么触发回传：埋点实时（表单提交即回传）还是定时任务（每小时汇总）——两者可并用，指标走定时、线索走实时最省心。
3. 是否需要「按单条内容看效果」（要的话回传时带 `contentRef`，且网站要能把内容和落地页对应上）。
