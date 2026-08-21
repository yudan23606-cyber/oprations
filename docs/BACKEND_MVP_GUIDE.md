# 后端、数据库、模型网关、账号体系与审计日志开发说明

日期：2026-07-02

## 1. 本次交付内容

已新增一个本地可运行的 Node 后端 MVP，用于承接正式化改造：

1. 后端 API 服务
2. 文件型数据库
3. 账号登录体系
4. Token 会话
5. 项目 API
6. 项目知识库 API
7. 选题、内容、线索、素材、成本 API
8. 模型路由
9. 模型网关
10. AI 成本记录
11. 审计日志

## 2. 启动方式

启动前端：

```bash
npm run start
```

启动后端：

```bash
npm run server
```

后端默认地址：

```text
http://127.0.0.1:8787
```

健康检查：

```bash
curl http://127.0.0.1:8787/api/health
```

## 3. 默认账号

```text
账号：admin
密码：admin123
```

登录接口：

```bash
curl -X POST http://127.0.0.1:8787/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"phone":"admin","password":"admin123"}'
```

返回中的 `token` 后续用于请求头：

```text
Authorization: Bearer <token>
```

## 4. 数据文件位置

当前 MVP 使用文件型数据库：

```text
server/data/ops-platform-db.json
```

这样做的原因：

- 当前环境没有安装 SQLite 驱动。
- 文件数据库不需要安装依赖，方便马上运行验证。
- API 和数据结构已按正式数据库方式设计，后续可以替换为 SQLite / PostgreSQL。

## 5. 后端文件结构

```text
server/
  index.js          API 入口
  config.js         配置
  db.js             文件数据库读写
  http.js           HTTP 工具
  auth.js           登录与 token 会话
  audit.js          审计日志
  modelGateway.js   模型路由与模型网关
  data/             本地数据文件
```

## 6. 已实现 API

### 健康检查

```text
GET /api/health
```

### 登录

```text
POST /api/auth/login
```

请求：

```json
{
  "phone": "admin",
  "password": "admin123"
}
```

### 当前用户

```text
GET /api/me
```

### 初始化数据

```text
GET /api/bootstrap
```

返回：

- 当前用户
- 项目列表
- 项目成员
- 模型路由
- 模板

### 项目

```text
GET /api/projects
POST /api/projects
```

### 项目集合接口

以下接口均按项目隔离：

```text
GET  /api/projects/:projectId/knowledge
POST /api/projects/:projectId/knowledge

GET  /api/projects/:projectId/topics
POST /api/projects/:projectId/topics

GET  /api/projects/:projectId/contents
POST /api/projects/:projectId/contents

GET  /api/projects/:projectId/leads
POST /api/projects/:projectId/leads

GET  /api/projects/:projectId/assets
POST /api/projects/:projectId/assets

GET  /api/projects/:projectId/costs
POST /api/projects/:projectId/costs
```

### 模型网关

```text
POST /api/ai/generate
```

请求：

```json
{
  "projectId": "project_xxx",
  "taskType": "文案生成",
  "input": {
    "topic": "选题",
    "platform": "小红书"
  }
}
```

当前为 mock 输出，但会记录：

- 使用的模型路由
- token 估算
- 成本

### 模型路由

```text
GET  /api/model-routes
POST /api/model-routes
```

### 审计日志

```text
GET /api/audit-logs
```

## 7. 审计日志记录范围

当前已记录：

1. 登录
2. 创建项目
3. 新增知识库
4. 新增选题
5. 新增内容
6. 新增线索
7. 新增素材
8. 新增成本记录
9. 调用 AI 生成
10. 新增模型路由

审计日志字段：

- userId
- projectId
- action
- resourceType
- resourceId
- detail
- ip
- createdAt

## 8. 模型网关说明

当前 `server/modelGateway.js` 是 mock 模型网关。

正式版应改成：

```text
前端请求
  ↓
后端 /api/ai/generate
  ↓
读取项目权限
  ↓
读取当前项目知识库
  ↓
按 taskType 找 modelRoutes
  ↓
调用真实 AI Provider
  ↓
执行风险审核
  ↓
记录 aiCostLogs
  ↓
记录 auditLogs
  ↓
返回结构化 JSON
```

不要在前端保存 AI Key。

## 9. 后续替换为 SQLite / PostgreSQL

当前 `server/db.js` 暴露了：

- `readDatabase()`
- `writeDatabase()`
- `transaction()`
- `id()`

正式改造时，可以保留 API 层，把 `server/db.js` 替换成真正数据库实现。

推荐正式表：

1. `users`
2. `sessions`
3. `roles`
4. `projects`
5. `project_members`
6. `knowledge_base`
7. `topics`
8. `content_items`
9. `assets`
10. `templates`
11. `workflows`
12. `workflow_runs`
13. `model_routes`
14. `ai_cost_logs`
15. `leads`
16. `audit_logs`

## 10. 生产环境必须整改

当前后端是开发 MVP，不能直接当生产系统。

正式上线前必须做：

1. 密码使用 bcrypt / argon2。
2. Token 使用 JWT 或服务端安全 session。
3. 增加 HTTPS。
4. 增加数据库。
5. 增加权限中间件。
6. 增加请求参数校验。
7. 增加分页和搜索。
8. 增加操作审计不可篡改策略。
9. 增加日志脱敏。
10. 增加备份恢复。
11. 增加 AI Key 环境变量管理。
12. 增加 CORS 白名单。

## 11. 环境变量

支持：

```bash
PORT=8787
DATA_DIR=server/data
JWT_SECRET=dev-secret-change-me
AI_PROVIDER=mock
AI_API_KEY=
AUDIT_ENABLED=true
CORS_ORIGIN=*
```

正式环境必须修改：

```text
JWT_SECRET
AI_API_KEY
CORS_ORIGIN
```

## 12. 下一步建议

下一步应做前后端打通：

1. 前端登录页
2. 前端保存 token
3. 前端从 `/api/bootstrap` 拉取数据
4. 项目、知识库、选题、内容改为调用 API
5. 工作流改为调用后端任务接口
6. 审核操作写入审计日志
7. 成本中心读取后端 `aiCostLogs`

## 13. M1 平台账号与 AI 模型编排

M1 将平台账号提升为项目资产，并提供以下项目级接口：

```text
GET/POST /api/projects/:projectId/platform-accounts
PATCH    /api/projects/:projectId/platform-accounts/:accountId
GET      /api/ai-models?capability=text_generation
GET/PATCH /api/projects/:projectId/ai-config
GET/PATCH /api/projects/:projectId/platform-accounts/:accountId/ai-config
GET      /api/projects/:projectId/ai-executions
```

创建账号示例：

```json
{
  "platform": "douyin",
  "accountName": "银行求职账号",
  "contentTypes": ["short_video"],
  "publishMode": "manual"
}
```

项目或账号 AI 配置使用相同结构：

```json
{
  "defaults": {
    "text_generation": {
      "primaryModelId": "model_xxx",
      "fallbackModelId": "model_yyy",
      "temperature": 0.7,
      "maxTokens": 2000,
      "timeoutMs": 60000,
      "retryCount": 1
    }
  }
}
```

实际调用优先级固定为：工作流节点显式配置 > 账号默认 > 项目默认 > 启用的系统路由 > 首个启用且能力匹配的模型。显式选择不存在、停用或能力不匹配的模型会返回错误，不会静默切换 Mock。主模型按 `retryCount` 重试后，才调用有效的备用模型；每次尝试均写入脱敏后的 `aiExecutionLogs`。

普通项目成员只能访问其有权项目的账号、配置与执行日志；AI 模型目录可读，模型新增和修改仅限超级管理员。API Key、Authorization、各类 token、密码、client secret 和 private key 只能来自服务器环境变量，不得放入请求体、响应或审计/执行日志。

## 14. M1 数据迁移与回滚

迁移前先设置正确的 `DATA_DIR`，再执行：

```bash
node server/migrate.js
```

命令在写入前将当前数据库复制到 `DATA_DIR/backups/db-<timestamp>.json`，并输出备份路径、创建账号数和回填引用数。重复执行是安全的，第二次正常应显示两个计数均为 0。

回滚步骤：停止服务；保留当前文件用于排查；将输出的备份文件复制回 `DATA_DIR/ops-platform-db.json`；重新启动并执行健康检查。旧工作流的 `platformAccounts` 快照保留一个兼容版本，新写入同时保存稳定的 `platformAccountIds` 和兼容快照。

M1 仍使用 JSON repository，以降低领域改造风险；它不承诺多进程写入或数据库级事务。未来 PostgreSQL 迁移必须保持本节 API 契约和 service/repository 边界，不能要求前端改变账号 ID、模型配置或执行日志格式。

## 15. M2 角色中心

M2 将角色作为“项目 + 平台账号”拥有的可复用资产。一个账号可以拥有多个角色；角色可授权给其他项目的指定账号使用，但被授权方只能读取和执行，不能修改角色、Prompt、参考文件或再次授权。

### 15.1 API 与主要请求体

角色列表、详情与创建：

```text
GET  /api/projects/:projectId/characters?accountId=:ownerAccountId
GET  /api/projects/:projectId/characters/:characterId?accountId=:consumerAccountId
POST /api/projects/:projectId/characters
PATCH /api/projects/:projectId/characters/:characterId
```

创建角色时 Prompt V1 与角色在同一事务中创建：

```json
{
  "ownerAccountId": "account_owner",
  "name": "阿杰",
  "type": "真人IP",
  "prompt": "你是阿杰，表达专业、自然。",
  "visualIdentity": { "appearance": "年轻白领" },
  "voiceConfig": { "style": "自然" },
  "prohibitedExpressions": ["保证结果"],
  "knowledgeRules": ["不得虚构事实"]
}
```

Prompt 版本与回滚：

```text
GET/POST /api/projects/:projectId/characters/:characterId/prompt-versions
POST     /api/projects/:projectId/characters/:characterId/rollback
```

```json
{
  "prompt": "V2 Prompt",
  "changeSummary": "调整表达方式",
  "expectedCurrentVersionId": "character_prompt_version_v1"
}
```

```json
{
  "sourceVersionId": "character_prompt_version_v1",
  "expectedCurrentVersionId": "character_prompt_version_v2"
}
```

每个 Prompt 版本均不可变。普通更新不能改 `currentPromptVersionId`；新增版本使用乐观并发字段 `expectedCurrentVersionId`，过期写入返回 `409`。回滚不会覆盖旧版本，而是复制源版本 Prompt 创建下一个连续版本，例如 V1、V2 后回滚 V1 会创建 V3。

参考文件：

```text
GET/POST /api/projects/:projectId/characters/:characterId/references
GET      /api/projects/:projectId/characters/:characterId/references/:referenceId/content
DELETE   /api/projects/:projectId/characters/:characterId/references/:referenceId
```

```json
{
  "filename": "face.png",
  "mimeType": "image/png",
  "referenceType": "face",
  "contentBase64": "<仅上传请求中出现的 Base64>"
}
```

允许的类型为 PNG、JPEG、WebP、MP4、WebM。默认每个角色最多 20 个有效参考文件，图片最大 10 MiB，视频最大 100 MiB；环境变量只能把上限调低，不能突破硬上限。数据库只保存相对路径和元数据，JSON 响应不返回 `relativePath`、绝对路径或上传字节。文件内容接口在每次读取时重新校验项目、账号、授权状态和文件边界。

授权与可用角色：

```text
GET/POST /api/projects/:ownerProjectId/characters/:characterId/grants
PATCH    /api/projects/:ownerProjectId/characters/:characterId/grants/:grantId
GET      /api/projects/:consumerProjectId/available-characters?accountId=:consumerAccountId
GET      /api/projects/:ownerProjectId/characters/:characterId/usage
```

```json
{
  "targetProjectId": "project_consumer",
  "allowedAccountIds": ["account_a", "account_b"],
  "startsAt": "2026-08-01T00:00:00.000Z",
  "expiresAt": "2026-09-01T00:00:00.000Z"
}
```

`allowedAccountIds` 为空表示目标项目内有效账号均可使用；非空时只允许列出的目标项目账号。`expiresAt` 必须晚于 `startsAt`。未开始、已过期、已撤销、角色停用或账号停用都会使访问失效。撤销使用 `PATCH {"status":"revoked"}`；工作流每次真正执行前都会重新校验，撤销后已保存的工作流也不能发起新执行。

工作流创建或修改只接收稳定的 `characterId`，且选择角色时必须恰好选择一个消费账号：

```json
{
  "name": "角色内容工作流",
  "platformAccountIds": ["account_consumer"],
  "characterId": "character_xxx"
}
```

服务端生成只用于展示的 `characterSnapshot`，不接受客户端提供的 Prompt 快照。执行时使用角色当前有效 Prompt 版本并写入不可变的使用快照。旧 M1 工作流没有 `characterId` 时保持原路径运行，也不会被迁移强制补角色字段。

### 15.2 权限矩阵

| 操作 | 角色拥有项目负责人/`project:admin` | 拥有项目普通成员 | 被授权项目成员 | 无关项目成员 |
| --- | --- | --- | --- | --- |
| 查看拥有角色 | 允许 | 允许 | 仅能从自己的项目按有效授权读取 | 禁止 |
| 创建/修改角色 | 允许 | 禁止 | 禁止 | 禁止 |
| 新建 Prompt/回滚 | 允许 | 禁止 | 禁止 | 禁止 |
| 上传/停用参考文件 | 允许 | 禁止 | 禁止 | 禁止 |
| 创建/修改/撤销授权 | 允许 | 禁止 | 禁止 | 禁止 |
| 查看完整使用记录 | 允许 | 禁止 | 禁止 | 禁止 |
| 在工作流中使用 | 按拥有账号或有效授权 | 按账号权限 | 仅限有效授权指定账号 | 禁止 |

所有接口先做项目隔离，再做账号与角色授权判断。API Key、Authorization、token、密码、credential、private key、上传 Base64 和绝对路径不得进入角色数据、审计日志、执行日志或 JSON API 响应。

### 15.3 M2 迁移、备份与回滚

必须先停止写入流量，并把 `DATA_DIR` 指向目标实例，再执行：

```bash
node server/migrate.js
```

迁移在写入前将原始文件复制到 `DATA_DIR/backups/db-<timestamp>.json`，输出：

```json
{
  "ok": true,
  "createdAccounts": 0,
  "backfilledReferences": 0,
  "createdCharacterCollections": 5,
  "normalizedCharacters": 0,
  "repairedPromptPointers": 0,
  "backupPath": "/safe/data/backups/db-...json"
}
```

`ok`、`createdAccounts`、`backfilledReferences` 和 `backupPath` 是既有 M1 运维契约；M2 只追加三个角色迁移计数，不替换旧字段。再次执行时 `createdAccounts`、`backfilledReferences`、`createdCharacterCollections`、`normalizedCharacters`、`repairedPromptPointers` 五个变更计数必须均为 `0`。迁移保留全部 M1 数据；旧工作流不会新增 `characterId` 或角色快照。回滚步骤：停止后端；保存当前数据库用于排查；将首次迁移输出的备份复制回 `DATA_DIR/ops-platform-db.json`；确认参考文件目录与该备份时间点一致；单进程启动后执行健康检查与 smoke。

### 15.4 环境变量与部署限制

```text
DATA_DIR
CHARACTER_REFERENCE_MAX_ACTIVE=20
CHARACTER_REFERENCE_IMAGE_MAX_BYTES=10485760
CHARACTER_REFERENCE_VIDEO_MAX_BYTES=104857600
```

`DATA_DIR` 必须位于 Web 根目录之外，并由后端进程专用。当前存储仍是 JSON 文件，只允许一个后端进程写入；不支持多实例、多进程或共享盘并发写。生产密钥只通过服务器环境变量提供，不得写入 JSON、请求体或前端配置。

### 15.5 M3/M4 边界

M2 负责角色所有权、Prompt 版本、授权、参考文件安全边界和执行时角色快照。M3 自动分镜只能消费稳定 `characterId` 与已校验的使用快照，不在 M2 内实现镜头编排。M4 视频生成/Seedance Provider 可以读取视觉身份和明确授权的参考文件，但每次读取仍必须调用 M2 的可用性校验，不能直接读取文件路径、绕过授权或复用过期快照。Provider、视频任务编排和成片资产生命周期属于 M4，不在本阶段实现。
## 项目删除级联与审计保留策略

超级管理员删除项目时，服务端先把该项目的受控素材目录原子移动到隔离暂存区，再提交数据库级联；数据库提交失败会把目录移回原位，因此不会出现“项目仍在但素材已消失”的半删除状态。数据库提交成功后才清理暂存目录；若最终清理失败，响应会返回 `assetCleanupPending: true`，并在 `assetCleanupTasks` 留下不含绝对路径的受控补偿任务。后端启动时会在固定暂存根目录内重试这些任务，成功后移除任务，失败则记录重试次数和受限错误摘要。

删除会清除所有仍可参与执行的项目数据，包括 M1 的项目成员、平台账号、项目/账号 AI 配置，以及 M2 的角色、Prompt 版本、参考素材元数据和由该项目拥有或指向该项目的授权；项目工作流、知识、内容和其他项目级业务集合也同步级联。访问解析同时验证所有者项目和消费项目仍存在且可用，因此遗留引用一律 fail-closed，不能继续触发模型。

为满足事故追踪、成本核对和历史执行重建，`auditLogs`、`aiExecutionLogs`、`aiCostLogs` 与 `characterUsageLogs` 作为不可执行的历史审计记录保留。保留记录中的已删除项目/账号/角色 ID 仅用于历史关联，不会恢复访问能力；参考文件内容、服务器路径、凭据和 Token 不进入这些历史快照。

## 16. M3 短视频策划与分镜生产

M3 在 M1 的账号级 AI 编排和 M2 的角色授权基础上，增加独立的分镜领域：

```text
VideoProject
├── ScriptVersion[]
└── Storyboard
    └── Shot[]
        ├── ShotVersion[]
        ├── AssetCandidate[]
        ├── AssetConfirmation[]
        └── AssetRequirement[]
```

首期只接受 `9:16`、目标时长为 15 至 180 秒的短视频策划。M3 的终点是一个状态为 `READY_FOR_VIDEO`、只含稳定 ID 和结构化需求的清单。

> M3 不调用 Seedance 或其他视频 Provider，不生成图片、视频、音频或数字人字节，不运行 FFmpeg，也不发布内容。上述媒体生产能力属于 M4。

### 16.1 认证、响应 envelope 与错误

除登录外，以下接口均使用：

```text
Authorization: Bearer <token>
Content-Type: application/json
```

成功响应只使用三种顶层 envelope：

```json
{ "item": {} }
```

```json
{ "items": [] }
```

```json
{ "job": {} }
```

异步生成接口返回 `202 {"job": ...}`，随后使用 `GET /api/jobs/:jobId` 查询。安全错误使用 `{"error":"稳定错误信息"}`，不会返回 Provider 原文、堆栈、文件路径或敏感上下文。常见状态码为 `400`（输入错误）、`401`（未认证）、`403`（无权限）、`404`（项目内资源不存在）、`409`（状态、版本、授权或乐观并发冲突）。

### 16.2 API 一览

| 方法 | 路径 | 说明 | 成功 envelope |
| --- | --- | --- | --- |
| `GET` / `POST` | `/api/projects/:projectId/video-projects` | 筛选列表 / 创建视频项目 | `{items}` / `{item}` |
| `GET` / `PATCH` | `/api/projects/:projectId/video-projects/:videoProjectId` | 详情 / 更新草稿 | `{item}` |
| `GET` | `/api/projects/:projectId/video-projects/:videoProjectId/scripts` | 不可变剧本版本列表 | `{items}` |
| `POST` | `/api/projects/:projectId/video-projects/:videoProjectId/script/generate` | 排队生成并确认新剧本版本 | `{job}` |
| `POST` | `/api/projects/:projectId/video-projects/:videoProjectId/script/confirm` | 确认已有剧本版本 | `{item}` |
| `POST` | `/api/projects/:projectId/video-projects/:videoProjectId/storyboard/generate` | 排队生成结构化分镜 | `{job}` |
| `GET` | `/api/projects/:projectId/video-projects/:videoProjectId/storyboard` | 当前分镜、镜头、审核和事实源 | `{item}` |
| `POST` | `/api/projects/:projectId/video-projects/:videoProjectId/storyboard/review` | 管理员人工审核当前 revision | `{item}` |
| `POST` | `/api/projects/:projectId/video-projects/:videoProjectId/assets/plan` | 排队校验路由，并排序已进入受控候选集的素材 | `{job}` |
| `POST` | `/api/projects/:projectId/video-projects/:videoProjectId/finalize` | 原子校验并进入 `READY_FOR_VIDEO` | `{item}` |
| `GET` | `/api/projects/:projectId/video-projects/:videoProjectId/manifest` | 读取并重新校验 M4 清单 | `{item}` |
| `POST` | `/api/projects/:projectId/shots` | 人工新增镜头 | `{item}` |
| `PATCH` | `/api/projects/:projectId/shots/:shotId` | 新建编辑版本或停用镜头 | `{item}` |
| `POST` | `/api/projects/:projectId/shots/:shotId/regenerate` | 排队单镜头重生成 | `{job}` |
| `POST` | `/api/projects/:projectId/shots/:shotId/rollback` | 以旧版本为来源创建新版本 | `{item}` |
| `PATCH` | `/api/projects/:projectId/shots/reorder` | 调整稳定镜头 ID 的顺序 | `{item}` |
| `GET` | `/api/projects/:projectId/shots/:shotId/versions?videoProjectId=...` | 镜头版本历史 | `{items}` |
| `GET` | `/api/projects/:projectId/shots/:shotId/asset-candidates?videoProjectId=...` | 当前版本的安全候选素材 | `{items}` |
| `POST` | `/api/projects/:projectId/shots/:shotId/asset-confirmation` | 确认当前版本候选素材 | `{item}` |
| `GET` / `POST` | `/api/projects/:projectId/shots/:shotId/asset-requirements?videoProjectId=...` | 查看 / 创建当前版本需求单 | `{items}` / `{item}` |
| `GET` / `PATCH` | `/api/projects/:projectId/accounts/:accountId/storyboard-review-policy` | 读取 / 管理账号审核策略 | `{item}` |
| `GET` | `/api/jobs/:jobId` | 查询异步任务 | `{job}` |

列表接口支持 `status`、`platformAccountId`、`primaryCharacterId` 和 `workflowId` 查询参数。所有路由先验证消费项目访问权，再在消费项目内查资源；一个项目的 ID 不能用于探测另一个项目的资源。

### 16.3 主要请求示例

创建视频项目时必须绑定一个有效消费账号、主角色和可选工作流：

```json
{
  "platformAccountId": "account_consumer",
  "workflowId": "workflow_short_video",
  "title": "海岸湿地夜游",
  "topic": "潮间带生物如何适应夜间涨潮",
  "aspectRatio": "9:16",
  "targetDurationSeconds": 40,
  "primaryCharacterId": "character_guide"
}
```

生成节点接受受限的创作指令；服务端不会接受客户端提供的知识库、角色 Prompt 或模型执行快照：

```json
{
  "instructions": {
    "tone": "克制、具象",
    "audience": "亲子自然观察者",
    "constraints": ["统计信息必须引用已登记事实源"]
  }
}
```

确认剧本使用当前指针进行乐观并发：

```json
{
  "versionId": "script_version_002",
  "expectedCurrentVersionId": "script_version_001"
}
```

镜头编辑必须同时提交当前分镜 revision 和当前镜头版本：

```json
{
  "videoProjectId": "video_project_001",
  "expectedRevision": 4,
  "expectedCurrentVersionId": "shot_version_003",
  "visualType": "chart",
  "durationSeconds": 5,
  "transition": "cut",
  "consumerFactSourceId": "fact_source_tide_2026",
  "characterBindings": [
    { "role": "primary", "characterId": "character_guide" },
    { "role": "supporting", "characterId": "character_researcher" }
  ]
}
```

回滚和排序同样需要并发令牌：

```json
{
  "videoProjectId": "video_project_001",
  "sourceVersionId": "shot_version_001",
  "expectedCurrentVersionId": "shot_version_003",
  "expectedRevision": 4
}
```

```json
{
  "videoProjectId": "video_project_001",
  "expectedRevision": 5,
  "orderedShotIds": ["shot_002", "shot_001", "shot_003"]
}
```

素材确认固定到当前镜头版本：

```json
{
  "videoProjectId": "video_project_001",
  "candidateId": "asset_candidate_001",
  "expectedShotVersionId": "shot_version_004"
}
```

没有合适候选时，只创建结构化需求单，不生成媒体：

```json
{
  "videoProjectId": "video_project_001",
  "route": "ai_video",
  "notes": "夜间滩涂广角建立镜头",
  "constraints": ["9:16", "不得生成可辨识品牌标识"]
}
```

人工审核和最终确认均固定到当前状态：

```json
{ "expectedRevision": 5, "decision": "pass", "summary": "事实与授权均通过" }
```

```json
{ "expectedUpdatedAt": "2026-07-29T11:00:00.000Z" }
```

### 16.4 权限矩阵

| 能力 | 项目成员 | 当前账号运营人员 | 项目负责人 / `project:admin` | 超级管理员 |
| --- | --- | --- | --- | --- |
| 查看项目、剧本、分镜、版本、候选、需求单和清单 | 允许 | 允许 | 允许 | 允许 |
| 创建或修改视频草稿、触发生成、编辑/排序/重生成/回滚镜头 | 禁止，除非也是账号运营人员 | 允许 | 允许 | 允许 |
| 确认候选素材、创建需求单 | 禁止，除非也是账号运营人员 | 允许 | 允许 | 允许 |
| 修改账号 `manual` / `ai_auto` 策略 | 禁止 | 禁止 | 允许 | 允许 |
| 人工批准分镜、最终确认 `READY_FOR_VIDEO` | 禁止 | 禁止 | 允许 | 允许 |
| 修改被授权角色、Prompt、参考素材或 grant | 不因 M3 使用权而获得 | 不因 M3 使用权而获得 | 仅按 M2 所有权规则 | 按系统权限 |

账号运营权由 `canOperatePlatformAccount` 在服务端判断：账号必须属于消费项目且处于启用状态；若账号配置了显式运营人员列表，用户必须在列表内。授权角色的使用权不会提升项目管理权限。排队后仍会重新验证用户、项目、账号、工作流、角色及 grant；撤销或过期时不会调用模型，也不会写入部分版本。

### 16.5 状态机与任务状态

正常主路径：

```text
DRAFT
→ SCRIPT_GENERATING
→ SCRIPT_READY
→ STORYBOARD_GENERATING
→ STORYBOARD_REVIEW
→ STORYBOARD_APPROVED
→ ASSET_PLANNING
→ ASSET_REVIEW
→ READY_FOR_VIDEO
```

附加状态为 `FAILED`、`CANCELLED` 和 `AUTHORIZATION_REQUIRED`。允许的恢复边包括：

- `FAILED` 可回到对应待执行阶段或进入取消/授权修复；
- `AUTHORIZATION_REQUIRED` 在授权恢复后可回到尚未完成的生产阶段；
- 已批准、素材规划中、素材审核中或已经就绪的项目，只要剧本、镜头或素材发生变化，就失效并回到 `STORYBOARD_REVIEW` 或 `ASSET_PLANNING`；
- `READY_FOR_VIDEO` 不是绕过上游检查的永久许可，状态哈希或实时授权变化会让清单读取以 `409` fail closed；
- 非法转换返回 `409`，单镜头失败不会删除其他已成功镜头。

异步任务类型为：

```text
video.script.generate
video.storyboard.generate
video.storyboard.review
video.assets.plan
video.shot.regenerate
```

M3 任务公开状态为 `QUEUED`、`RUNNING`、`SUCCEEDED` 或 `FAILED`；最终清单校验仍兼容识别历史 `COMPLETED` 成功记录。任务携带稳定幂等键和有限租约；重复投递不会重复创建已应用的剧本、镜头或审核结果。失败任务 DTO 只返回 `Storyboard job failed safely.`。

### 16.6 人工审核与 AI 自动审核

账号策略默认为 `manual`：分镜生成后固定停在 `STORYBOARD_REVIEW`，只有项目管理员对当前 `storyboardRevision + scriptVersionId` 提交通过决定后才能继续。

`ai_auto` 只有在以下条件全部满足时才自动进入 `STORYBOARD_APPROVED` 并排队素材规划：

1. 视频项目创建时的策略快照和当前账号策略都仍为 `ai_auto`；
2. AI 审核结构完整；
3. `decision` 的值精确等于小写字符串 `pass`；
4. 审核任务成功，且任务、审核记录、当前 storyboard ID、revision 和剧本版本精确一致。

`approve` 只作为人工审核请求的兼容输入并被规范化为 `pass`，不是 AI 自动审核的通过值。AI 返回 `reject`、`rejected`、`revise`、`changes_required`、其他大小写/别名、不确定结果、Schema 错误、超时或主备模型均失败时，一律留在人工审核。工作流只能把账号策略收紧为 `manual`，不能把账号的 `manual` 降级为 `ai_auto`。

### 16.7 六类 AI 节点和模型优先级

| 节点 | 能力 | 产物 |
| --- | --- | --- |
| `video_script` | `text_generation` | 结构化剧本版本 |
| `storyboard_generate` | `text_generation` | 分镜与初始镜头 |
| `shot_prompt_generate` | `text_generation` | 单镜头重生成结果 |
| `shot_route` | `text_generation` | 对当前不可变镜头版本的路由校验结果 |
| `asset_rank` | `text_generation` | 已安全过滤候选集的排序 |
| `storyboard_review` | `review` | 精确审核决定与问题列表 |

主模型解析优先级固定为：

```text
工作流/当前节点配置
→ 当前消费账号配置
→ 当前消费项目配置
→ 系统模型路由
→ 首个启用且能力匹配的系统模型
```

即 `node > account > project > system`。参数从系统路由、项目、账号、节点逐层覆盖；主模型按配置重试后才使用能力匹配的备用模型。每次真正调用前重新解析并比较模型分配，排队后模型停用、能力变化或配置漂移都会在调用前拒绝。Prompt 只由消费项目事实、平台规则、服务端解析的角色执行快照、节点规则和本次选题/剧本组成；模型输出先通过 JSON Schema、枚举、时长、角色 ID、素材 ID、能力和授权验证，之后才能写入事务。

### 16.8 不可变版本、revision 与乐观并发

- `ScriptVersion` 与 `ShotVersion` 创建后不可修改；编辑、AI 重生成和回滚都追加单调递增的新版本；
- 回滚保存 `sourceVersionId`，不会覆盖或删除历史；
- `Shot` 只保存稳定身份、顺序、状态和 `currentVersionId`；排序不会改变 `shotId`；
- 修改视频项目需要 `expectedUpdatedAt`；剧本确认需要 `expectedCurrentVersionId`；镜头编辑、停用和回滚同时需要 `expectedRevision + expectedCurrentVersionId`；排序需要 `expectedRevision`；候选确认需要 `expectedShotVersionId`；
- 任一令牌过期均返回 `409`，不会局部写入；
- 任何镜头版本变化都会使旧候选失效、旧确认进入 `needs_reconfirmation`、旧需求单变为历史，并撤销下游审核/就绪状态；
- `video.assets.plan` 只能为审核通过的当前镜头版本保存候选、需求和检查点，不能借路由阶段改写 `ShotVersion` 或 storyboard revision。路由输出与已审核版本不一致时 fail closed。

### 16.9 八类 Shot Router

```text
ai_video
project_asset
screen_recording
image
ui_demo
text_animation
chart
avatar
```

路由由 AI 提议、服务端确定性校验。产品真实 UI 不能路由到 `ai_video`；必须准确呈现的文字不能使用 `ai_video`、`image` 或 `avatar`；`chart` 必须引用当前消费项目的有效 `consumerFactSourceId`。场景、动作、台词、运镜、屏幕文字和生成需求均由本次选题、确认剧本和消费项目事实动态产生，系统没有银行、面试、办公室或整理简历等默认场景。

`ai_video`、`image`、`chart`、`avatar` 等值在 M3 只描述后续需求，不代表已经生成媒体。

### 16.10 素材发现、排序、确认和 `needs_validation`

素材处理顺序不可交换：

1. 服务端先按消费项目、当前账号、角色授权、素材状态、类型、9:16、时长和文件能力确定性过滤；
2. AI 只能对这个过滤后的候选 ID 集合排序，不能引入新 ID；
3. 保存有限分数、排名和推荐理由；
4. 账号运营人员以当前 `shotVersionId` 确认一个候选；
5. 没有合适候选时创建恰好一个当前版本的结构化需求单。

可检索范围只有消费项目素材、消费账号允许的产品/UI/录屏素材和当前已授权角色的 M2 参考素材。角色拥有方的普通素材、知识库、账号凭据和 AI 配置不会进入候选集。

候选和需求可能带 `validationStatus: "needs_validation"`，镜头变化会产生 `needs_reconfirmation`。这两类状态，以及授权、素材身份、版本、兼容性或事实源漂移，都会阻止确认和最终清单。数据库和 DTO 只保存/返回受控 ID、版本、有限元数据和授权快照，不保存绝对路径或文件字节。

### 16.11 Task 8 工作流队列意图

启用 M3 的工作流只保存稳定配置：单一消费账号、主角色、目标时长、可选的更严格人工审核覆盖，以及六节点模型配置。前端提交的角色/账号快照会被丢弃并由服务端重建。

手动运行、定时运行和复盘/修订运行先排入包装任务 `m3.workflow.run`，其 payload 固定：

```json
{
  "executionMode": "m3",
  "workflowId": "workflow_short_video",
  "m3SnapshotId": "<sha256>",
  "storyboardJobType": "video.script.generate",
  "videoProjectId": "<可选稳定 ID>"
}
```

该包装任务表达的是“排队时选择了 M3”的不可变意图，不能在处理时因工作流后来关闭而回退到旧 M1/M2 执行路径。处理器会读取最新数据库，验证工作流仍启用且快照哈希未漂移，再创建或复用稳定 `videoProjectId`，最后只排入本节定义的 Task 4 分镜任务。包装任务本身不直接调用 Provider。旧工作流没有 `m3` 字段时继续使用 `executionMode: "legacy"`，迁移不会强制补 M3 字段。

### 16.12 `READY_FOR_VIDEO` 与 M4 重校验契约

`POST .../finalize` 在同一事务中检查并固定：

- 活跃消费项目、账号、平台和可选工作流绑定；
- 当前确认的不可变剧本版本；
- 当前 storyboard ID 和正整数 revision；
- 当前 revision 和剧本版本的精确人工/AI 通过记录；
- 所有有效镜头的当前不可变版本、顺序和八路由校验；
- 总时长 15 至 180 秒，并位于目标时长 `max(1 秒, 10%)` 容差内；
- 主角色和每个配角的实时 M2 授权；
- 每个镜头恰好有一个仍有效的确认素材，或一个仍有效的结构化需求单；
- 当前相关异步任务均已成功，不存在 `needs_validation`、`needs_reconfirmation`、授权或失败阻断状态。

返回清单示例：

```json
{
  "item": {
    "videoProjectId": "video_project_001",
    "consumer": {
      "projectId": "project_consumer",
      "accountId": "account_consumer",
      "platform": "douyin"
    },
    "scriptVersionId": "script_version_002",
    "storyboard": {
      "id": "storyboard_001",
      "revision": 5,
      "reviewId": "storyboard_review_003"
    },
    "shots": [
      {
        "shotId": "shot_001",
        "shotVersionId": "shot_version_004",
        "visualType": "ai_video",
        "durationSeconds": 5,
        "characterIds": ["character_guide"],
        "routedRequirement": { "visualType": "ai_video" },
        "requirement": {
          "requirementSheetId": "asset_requirement_001",
          "compatibilityState": "validated"
        }
      }
    ],
    "totalDurationSeconds": 40,
    "authorizationVerifiedAt": "2026-07-29T12:00:00.000Z"
  }
}
```

清单没有路径、Prompt、知识库原文、授权凭据或媒体字节。M4 不得把 `authorizationVerifiedAt` 当作永久授权：在读取素材、读取角色参考文件、创建 Provider 任务和每次实际调用 Provider 前，必须重新验证项目、账号、平台、工作流、角色/grant、素材身份与版本、`shotId + shotVersionId` 以及清单状态哈希。任一变化都应阻断或要求重新确认，不能静默换用新版本。

### 16.13 M3 迁移、备份与单进程限制

停止写入后设置目标 `DATA_DIR` 并执行：

```bash
node server/migrate.js
```

迁移继续返回 M1/M2 字段，并追加：

```json
{
  "ok": true,
  "createdAccounts": 0,
  "backfilledReferences": 0,
  "createdCharacterCollections": 0,
  "normalizedCharacters": 0,
  "repairedPromptPointers": 0,
  "createdStoryboardCollections": 10,
  "normalizedVideoProjects": 0,
  "repairedStoryboardPointers": 0,
  "backupPath": "<管理员可见备份路径或 null>"
}
```

十个 M3 集合为 `videoProjects`、`scriptVersions`、`storyboards`、`shots`、`shotVersions`、`assetCandidates`、`assetConfirmations`、`assetRequirements`、`storyboardReviews` 和 `storyboardReviewPolicies`。迁移保留 M1/M2 数据和没有 M3 字段的旧工作流；只为缺失视频项目补安全默认值，并把无效/跨作用域的剧本、分镜或镜头当前指针清为 `null`，不会猜测替代 ID。

如果数据库文件已存在，命令必须先成功创建 `DATA_DIR/backups/db-<timestamp>.json` 才能写入；备份、读取或写入失败都不得返回 `ok: true`。连续执行第二次时八个变更计数必须全部为 `0`，`backupPath` 不是变更计数。

当前 repository 是单 JSON 文件，只允许一个后端进程写同一 `DATA_DIR`，不支持多进程、多实例、共享盘并发或数据库级事务。部署扩容前必须先迁移到支持并发事务的数据库，同时保持本节稳定 ID、版本、envelope 和权限契约。

### 16.14 敏感数据和日志边界

面向项目成员的 `GET /api/projects/:projectId/ai-executions` 采用闭合字段和值白名单，只返回有长度上限的执行记录/项目/账号/工作流/节点/模型 ID，有限状态、模型名称、token usage、cost、耗时、时间戳和稳定安全错误。ID/枚举字段必须符合受控标识符格式，否则返回空值；provider/model 等显示值先执行路径、凭据、token、Prompt/context 的值级过滤；时间戳必须能规范化为 ISO；usage 只投影已知 token 数值键和固定 detail 子键，不复制数组或未知嵌套键；错误 name/code/message 使用固定安全分类，不使用持久化原值。该 DTO 不返回 `workflowRunId`、`invocationId`/parent/root lineage、`promptHash`、`inputSnapshot`、`outputSnapshot` 或任意 Prompt/上下文。其他 API DTO、任务结果、审核记录、审计明细和 M4 清单采用同样的最小披露原则，并递归移除或脱敏：

- API Key、Bearer/JWT、GitHub/云厂商/token 形态的字符串、密码、credential、private key；
- Prompt、无限制知识库原文、角色拥有方知识、Provider 请求/响应正文和原始错误；
- 绝对/相对存储路径、字节、Buffer、Base64 上传内容；
- invocation、trace、correlation、checkpoint、lease 和内部 metadata。

后端为了幂等恢复、成本关联和 READY_FOR_VIDEO 一致性校验，仍在服务器专用 JSON repository 中保留内部 invocation lineage、Prompt 哈希以及已经执行现有敏感键脱除和长度限制的输入/输出快照。这些内部记录不是前端 AI 执行日志 DTO，不得通过通用 `sanitize` 后直接返回、导出到公开日志或交给客户端。审计只记录受控项目/视频/剧本/分镜/revision/镜头/候选/需求/模型 ID、有限状态和版本。外部错误始终转换为稳定安全文案。生产密钥仅从服务器环境变量读取，绝不能放入工作流、M3 请求体、JSON 数据库或前端配置。

### 16.15 运维验证与回滚入口

完整发布、迁移复跑、隔离 smoke、回滚和 M4 上线前重校验步骤见 [PHASE6_DELIVERY.md](./PHASE6_DELIVERY.md)。最低验证命令为：

```powershell
npm.cmd test
npm.cmd run check
node server/smoke-test.js
git diff --check
```

隔离 smoke 使用临时 `DATA_DIR` 验证非银行动态选题、多角色、六节点、八路由、审核、素材需求、单镜头重生成/回滚、授权撤销/恢复和确定性无路径清单。成功或失败后必须先确认子进程退出再清理临时数据；若终止失败，禁止删除该进程仍可能使用的 `DATA_DIR`，须在目录内留下 `stage=stop-server`、受限 PID、最多 5 次且不含路径的补偿记录，待运维确认进程退出后重试清理。仅目录删除失败时记录 `stage=remove-data-dir`。
