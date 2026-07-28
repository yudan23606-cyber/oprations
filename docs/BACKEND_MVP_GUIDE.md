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
