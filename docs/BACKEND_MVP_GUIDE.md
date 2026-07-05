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
