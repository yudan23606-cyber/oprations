# M1 平台账号与 AI 模型编排设计

## 目标

在不破坏现有项目、工作流和内容数据的前提下，将平台账号从工作流内嵌配置升级为项目级长期资产，并实现“节点指定 > 账号默认 > 项目默认 > 系统默认”的模型解析规则。M1 不接入视频生成，也不引入 IP 角色；它为后续角色、分镜和 Seedance 模块提供稳定外键与执行接口。

## 范围

M1 包含：

- 项目下的平台账号 CRUD、启停和项目隔离；
- AI 供应商及模型目录，包含能力标签；
- 项目级、账号级和工作流节点级 AI 配置；
- 主模型、备用模型、参数和重试配置；
- 实际执行时应用配置优先级；
- AI 执行快照与成本日志；
- 旧工作流 `platformAccounts` 和 `modelRoutes` 的兼容迁移；
- 对应前端管理页面及自动化测试。

M1 不包含：

- IP 角色中心；
- Prompt 版本系统；
- 分镜、Shot Router、Seedance 或 FFmpeg；
- 项目自带 API Key；
- 完整 PostgreSQL 切换。

正式数据库迁移作为独立基础设施任务实施。M1 首先延续当前 JSON repository，以最小风险验证领域模型和 API；所有业务访问通过 repository/service 边界，后续替换 PostgreSQL 时不改前端契约。

## 方案选择

### 采用：渐进式领域拆分

保留现有 Node.js 和原生前端，新增独立的账号、AI 配置、模型解析和执行日志模块。`server/index.js` 仅增加路由转发，业务规则进入小型 service 文件。

优点是兼容现有部署、改造风险低，并能先交付用户可见能力。缺点是 M1 期间仍使用 JSON 持久化。

### 未采用：一次性重写

直接迁移框架和 PostgreSQL 会同时改变运行时、部署、数据模型和业务行为，验收面过大，不适合作为首个里程碑。

### 未采用：继续扩展内嵌 JSON

只在 `workflow.platformAccounts` 和 `nodeAiConfig` 中继续加字段无法提供稳定账号 ID、跨工作流复用和可靠配置继承，会阻碍后续角色与视频任务。

## 数据模型

### PlatformAccount

字段：`id`、`projectId`、`platform`、`accountName`、`handle`、`contentTypes[]`、`authStatus`、`publishMode`、`status`、`createdAt`、`updatedAt`。

账号必须属于一个项目；普通成员只能访问其有权限的项目账号。删除默认采用停用，已有工作流引用不失效。

### AIModel

字段：`id`、`provider`、`modelName`、`displayName`、`capabilities[]`、`status`、`unitCost`、`createdAt`、`updatedAt`。

能力首批包含：`text_generation`、`reasoning`、`vision`、`image_generation`、`video_generation`、`review`。节点只能选择具备所需能力且已启用的模型。

### ProjectAIConfig / AccountAIConfig

两者使用相同配置结构：

```json
{
  "defaults": {
    "text_generation": { "primaryModelId": "", "fallbackModelId": "" },
    "reasoning": { "primaryModelId": "", "fallbackModelId": "" },
    "review": { "primaryModelId": "", "fallbackModelId": "" }
  }
}
```

### WorkflowNodeAIConfig

工作流继续保存节点配置快照，但使用模型 ID：`executionMode`、`primaryModelId`、`fallbackModelId`、`temperature`、`maxTokens`、`timeoutMs`、`retryCount`。空值表示继承。

### AIExecutionLog

保存 `projectId`、`accountId`、`workflowId`、`workflowRunId`、`nodeKey`、`taskType`、`provider`、`modelId`、`modelName`、`configSource`、`promptHash`、`inputSnapshot`、`outputSnapshot`、`tokenUsage`、`cost`、`durationMs`、`status`、`error`、`createdAt`。敏感字段和 API Key 永不写入日志。

## 模型解析

`resolveModelConfig(context)` 接收项目、账号、工作流节点和能力要求，按以下顺序合并：

1. 节点显式模型与参数；
2. 账号对应能力的默认模型；
3. 项目对应能力的默认模型；
4. 系统 `modelRoutes` 兼容默认；
5. 系统启用模型中的首个兼容模型。

如果显式模型不存在、被停用或能力不匹配，返回可读的配置错误，不静默换成 Mock。只有未显式配置且系统处于 Mock 模式时才允许使用 Mock。

主模型调用失败后，按节点 `retryCount` 重试；仍失败且备用模型有效时切换备用模型。每次尝试单独写执行日志，最终调用结果记录实际使用的模型。

## API

- `GET/POST /api/projects/:projectId/platform-accounts`
- `PATCH /api/projects/:projectId/platform-accounts/:accountId`
- `GET /api/ai-models`
- `POST/PATCH /api/ai-models`（超级管理员）
- `GET/PATCH /api/projects/:projectId/ai-config`
- `GET/PATCH /api/projects/:projectId/platform-accounts/:accountId/ai-config`
- `GET /api/projects/:projectId/ai-executions`

所有项目级接口复用 `canAccessProject`。模型目录普通运营人员可读，供应商和模型增删仅超级管理员可操作。

## 前端

项目空间新增“平台账号”和“AI 配置”页签：

- 平台账号页管理账号基本信息和状态；
- 项目 AI 配置按能力选择主、备用模型；
- 账号详情允许覆盖项目默认；
- 工作流创建器从正式账号列表选择账号，不再手写 `平台=账号=内容类型`；
- 每个 AI 节点可选择“继承账号配置”或指定模型；
- 下拉框只显示能力匹配模型，并展示配置来源。

## 兼容迁移

启动时扫描旧工作流的 `platformAccounts`，按 `projectId + platform + accountName` 去重创建正式账号，并回写 `accountId`。保留旧字段一个版本用于回滚，但新写入使用账号 ID。

现有 `modelRoutes` 作为系统默认兼容层。已存在的 `aiModels` 数据会补齐能力和状态默认值，历史工作流不被新配置覆盖。

## 错误与安全

- 跨项目账号 ID 返回 403/404，不泄露对象是否存在；
- 无兼容模型时阻止执行并创建异常任务；
- API Key 仍仅从服务端环境变量读取；
- 执行日志对 Prompt 输入做长度限制和敏感字段清理；
- 配置更新进入审计日志；
- 删除被工作流引用的账号时转为停用。

## 测试与验收

使用 Node 内置 `node:test`，避免新增测试框架依赖。至少覆盖：

- 平台账号项目隔离、创建、更新和停用；
- 旧账号迁移幂等；
- 四级模型解析优先级；
- 能力过滤、停用模型和配置错误；
- 主模型重试及备用模型切换；
- 执行日志实际模型和配置来源；
- 工作流从账号和节点继承模型；
- 前端基础交互的 API 契约；
- 现有语法检查与 smoke test 回归。

验收案例：项目创建抖音账号，项目默认文案模型为 DeepSeek，账号覆盖为 OpenAI，某工作流分镜节点再指定 DeepSeek；执行后文案使用 OpenAI、分镜使用 DeepSeek，日志完整记录来源，其他项目和账号不受影响。

## 后续里程碑接口

M2 的 `Character.accountId`、M3 的 `Workflow.accountId` 和 M4 的 `VideoProject.accountId` 均引用本设计的正式账号 ID。模型解析器支持未来 `video_generation` 能力，因此 Seedance Provider 接入时无需修改配置继承规则。
