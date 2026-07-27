# M2 IP 角色中心设计

**文档版本：** V1.0  
**里程碑：** M2  
**依赖：** M1 项目/平台账号级 AI 模型编排  
**状态：** 已确认

## 1. 目标

M2 在 M1 的稳定项目账号 ID 和模型执行链路上新增 IP 角色中心。角色成为项目账号长期持有、可复用、可审计的内容资产，并在内容生成时约束“谁在表达、如何表达”。

M2 必须实现：

- 一个角色归属于一个项目账号；
- 一个项目账号可以拥有多个角色；
- 角色固定 Prompt、视觉身份、声音配置和禁止表达；
- Prompt 自动版本、历史查看和回滚；
- 角色参考图片和视频上传；
- 同项目及跨项目授权；
- 授权可限制目标项目中的具体账号；
- 工作流选择角色并在内容生成时注入角色 Prompt；
- 执行前实时校验角色、账号和授权状态；
- 使用记录及历史版本快照。

## 2. 范围边界

### 2.1 M2 包含

- IP 角色中心；
- 角色基础资料；
- 固定角色 Prompt；
- Prompt 版本管理；
- 视觉身份；
- 声音配置；
- 参考图片和视频；
- 角色授权管理；
- 工作流角色选择；
- 角色 Prompt 组装；
- 角色使用日志；
- M1 旧工作流兼容。

### 2.2 M2 不包含

- 自动分镜；
- Shot Router；
- Seedance 视频生成；
- FFmpeg 自动剪辑；
- 数字人或真实语音克隆；
- AI 自动修改固定角色 Prompt；
- PostgreSQL 正式迁移。

M2 继续使用 M1 的单进程 JSON repository 和项目素材目录。PostgreSQL 迁移作为独立基础设施里程碑实施。

## 3. 核心关系

```text
Project
└── PlatformAccount
    ├── Character A
    ├── Character B
    └── Character C

Character
├── Prompt Versions
├── Visual Identity
├── Voice Config
├── Reference Assets
├── Grants
└── Usage Logs
```

每个角色只有一个所有者账号 `ownerAccountId`。跨账号使用通过授权完成，不改变角色所有权。跨账号复制作为独立操作，复制后生成新角色和新所有权关系。

## 4. 数据模型

M2 新增五个集合：

```text
characters
characterPromptVersions
characterReferences
characterGrants
characterUsageLogs
```

### 4.1 Character

```json
{
  "id": "character_xxx",
  "projectId": "project_a",
  "ownerAccountId": "account_a",
  "name": "阿杰",
  "type": "真人IP",
  "summary": "普通求职者视角的面试经验分享者",
  "status": "active",
  "currentPromptVersionId": "character_prompt_version_xxx",
  "visualIdentity": {
    "gender": "男",
    "age": "26",
    "appearance": "中国年轻白领",
    "face": "偏瘦长脸",
    "hair": "黑色短发",
    "clothing": "浅蓝衬衣与深色休闲西装",
    "height": "约178cm",
    "bodyType": "匀称",
    "personalityStyle": "真实、理性、略带自嘲",
    "visualStyle": "真实纪实",
    "defaultSceneStyle": "自然办公与求职场景"
  },
  "voiceConfig": {
    "provider": "",
    "voiceId": "",
    "style": "自然、轻松、非播音腔",
    "speed": 1,
    "pitch": 0,
    "emotion": "自然"
  },
  "prohibitedExpressions": [
    "保证上岸",
    "100%通过"
  ],
  "knowledgeRules": [],
  "createdBy": "user_xxx",
  "createdAt": "2026-07-27T00:00:00.000Z",
  "updatedAt": "2026-07-27T00:00:00.000Z"
}
```

`projectId` 必须与所有者账号的 `projectId` 一致。`ownerAccountId` 创建后不可直接修改；角色转移必须作为未来独立流程设计。

### 4.2 CharacterPromptVersion

```json
{
  "id": "character_prompt_version_xxx",
  "characterId": "character_xxx",
  "version": 3,
  "prompt": "完整固定角色 Prompt",
  "changeSummary": "回滚至 V1 的表达风格",
  "sourceVersionId": "character_prompt_version_v1",
  "createdBy": "user_xxx",
  "createdAt": "2026-07-27T00:00:00.000Z"
}
```

版本记录不可覆盖或删除。每次正式修改创建下一个递增版本。回滚不会改变旧记录，而是复制目标历史版本内容并创建新版本。

### 4.3 CharacterReference

```json
{
  "id": "character_reference_xxx",
  "characterId": "character_xxx",
  "projectId": "project_a",
  "mediaType": "image",
  "referenceType": "face_front",
  "relativePath": "characters/character_xxx/reference_xxx.png",
  "originalName": "front.png",
  "mimeType": "image/png",
  "size": 102400,
  "sha256": "hex",
  "status": "active",
  "uploadedBy": "user_xxx",
  "createdAt": "2026-07-27T00:00:00.000Z"
}
```

数据库只保存相对路径和元数据，不保存服务器绝对路径。角色授权仅共享被明确关联到角色且状态有效的参考素材，不共享所有者项目的完整素材库。

### 4.4 CharacterGrant

```json
{
  "id": "character_grant_xxx",
  "characterId": "character_xxx",
  "ownerProjectId": "project_a",
  "targetProjectId": "project_b",
  "allowedAccountIds": [
    "account_b1",
    "account_b2"
  ],
  "status": "active",
  "startsAt": "2026-07-27T00:00:00.000Z",
  "expiresAt": null,
  "createdBy": "user_xxx",
  "revokedBy": null,
  "revokedAt": null,
  "createdAt": "2026-07-27T00:00:00.000Z",
  "updatedAt": "2026-07-27T00:00:00.000Z"
}
```

授权必须指定目标项目，并可通过 `allowedAccountIds` 限制目标账号。列表为空表示目标项目下所有有效账号均可使用。目标账号必须属于目标项目。

被授权方不能修改、删除、回滚或转授权角色。所有者可以停用或撤销授权。授权状态变化只影响新执行，不删除历史内容。

### 4.5 CharacterUsageLog

```json
{
  "id": "character_usage_xxx",
  "characterId": "character_xxx",
  "promptVersionId": "character_prompt_version_xxx",
  "ownerProjectId": "project_a",
  "ownerAccountId": "account_a",
  "consumerProjectId": "project_b",
  "consumerAccountId": "account_b1",
  "workflowId": "workflow_xxx",
  "workflowRunId": "workflow_run_xxx",
  "nodeKey": "content",
  "grantId": "character_grant_xxx",
  "snapshot": {
    "characterName": "阿杰",
    "prompt": "执行时角色 Prompt",
    "visualIdentity": {},
    "voiceConfig": {},
    "prohibitedExpressions": []
  },
  "createdAt": "2026-07-27T00:00:00.000Z"
}
```

历史日志保存执行时的受控角色快照。日志不保存参考文件内容、API Key、Token 或服务器绝对路径。

## 5. 权限模型

### 5.1 所有者权限

角色所有者账号所在项目的管理员可以：

- 创建和编辑角色；
- 创建 Prompt 新版本；
- 回滚 Prompt；
- 上传和停用参考素材；
- 创建、修改和撤销授权；
- 查看完整使用记录。

### 5.2 被授权方权限

目标项目成员在满足以下全部条件时可以调用角色：

- 有权访问目标项目；
- 角色状态有效；
- 所有者账号状态有效；
- 授权处于有效时间范围；
- 授权未撤销；
- 当前消费账号在 `allowedAccountIds` 范围内，或该列表为空；
- 消费账号属于目标项目且状态有效。

被授权方只能查看调用所需的角色资料，不能读取内部授权管理信息、修改角色、创建版本、回滚、删除素材或再次授权。

### 5.3 信息隔离

跨项目授权不共享：

- 所有者项目知识库；
- 所有者项目普通素材；
- 所有者平台账号凭据；
- 所有者项目 AI 配置；
- 角色以外的项目数据。

模型选择继续使用消费项目和消费账号的 M1 配置。角色只提供表达约束。

## 6. Prompt 版本规则

- 创建角色时必须创建 V1；
- 每次正式保存 Prompt 创建新版本；
- 旧版本只读；
- `currentPromptVersionId` 指向当前生效版本；
- 回滚创建新版本，不覆盖历史；
- AI 只能提出 Prompt 优化建议，不能自动发布新版本；
- 并发更新必须带当前版本 ID，不一致时返回 409；
- 历史内容始终保留执行时版本快照。

## 7. 参考素材

参考图片和视频上传到项目隔离目录：

```text
data/assets/projects/:projectId/characters/:characterId/
```

允许的类型和大小由服务端配置。M2 默认建议：

- 图片：PNG、JPEG、WebP，单文件不超过 10 MB；
- 视频：MP4、WebM，单文件不超过 100 MB；
- 每个角色最多 20 个有效参考文件。

上传时计算 SHA-256。相同角色下相同哈希文件不重复保存。下载和预览必须通过鉴权路由，禁止暴露绝对路径或静态目录遍历。

## 8. API 设计

```text
GET/POST   /api/projects/:projectId/characters
GET/PATCH  /api/projects/:projectId/characters/:characterId

POST/GET   /api/projects/:projectId/characters/:characterId/prompt-versions
POST       /api/projects/:projectId/characters/:characterId/rollback

POST/GET   /api/projects/:projectId/characters/:characterId/references
DELETE     /api/projects/:projectId/characters/:characterId/references/:referenceId
GET        /api/projects/:projectId/characters/:characterId/references/:referenceId/content

POST/GET   /api/projects/:projectId/characters/:characterId/grants
PATCH      /api/projects/:projectId/characters/:characterId/grants/:grantId

GET        /api/projects/:projectId/available-characters
GET        /api/projects/:projectId/characters/:characterId/usage
```

响应沿用 M1 约定：

```json
{ "items": [] }
```

```json
{ "item": {} }
```

所有路由先校验项目访问，再查角色或授权，避免泄露跨项目资源是否存在。

## 9. 前端设计

项目空间新增“IP 角色”页签，包含：

- 我方角色；
- 获得授权的角色；
- 已授权出去的角色。

角色详情包含：

- 基础资料；
- 固定角色 Prompt；
- 视觉身份；
- 参考图片和视频；
- 声音配置；
- 禁止表达；
- Prompt 历史版本；
- 授权管理；
- 使用记录。

账号页面可以显示该账号拥有的角色数量和可用授权角色数量。停用角色使用非破坏性状态更新，不提供物理删除。

## 10. 工作流接入

创建和编辑工作流的选择顺序：

```text
项目
→ 平台账号
→ IP 角色
→ 内容类型
→ 任务
→ AI 节点
```

选择账号后，只显示：

- 当前账号自有的有效角色；
- 授权给当前项目且允许当前账号调用的有效角色。

工作流保存稳定 `characterId`，并保存用于展示的兼容快照。旧工作流没有角色 ID 时继续运行，M2 兼容期内不强制补角色。

手动运行、定时任务入队和实际任务处理器执行前都必须重新校验角色、所有者账号、消费账号和授权状态。

## 11. Prompt 组装

内容节点的系统上下文按以下顺序组装：

```text
项目知识检索结果
+ 平台规则
+ 当前角色 Prompt 版本
+ 角色禁止表达
+ 品牌规则
+ 当前任务要求
+ 输出格式
```

角色授权不会将所有者项目知识库注入消费项目。知识事实始终来自消费项目知识库；角色只决定表达身份和风格。

角色 Prompt 和模型配置保持解耦。模型仍按 M1 的：

```text
节点 > 消费账号 > 消费项目 > 系统路由 > 兼容模型
```

顺序解析。

## 12. 错误处理

- 无项目访问权限：403；
- 角色在当前可见范围内不存在：404；
- 角色、账号或授权已停用：400；
- 授权未生效或已过期：400；
- Prompt 版本冲突：409；
- 文件类型、大小、数量或哈希不合规：400；
- 参考素材不存在或无权查看：404；
- 任务入队后权限被撤销：任务失败并保存可读错误，不调用模型。

## 13. 测试策略

自动化测试必须覆盖：

- 角色创建、编辑和非破坏停用；
- 一个账号拥有多个角色；
- 跨项目和跨账号隔离；
- Prompt 版本不可变、递增和回滚新版本；
- 并发版本冲突；
- 授权创建、账号限制、有效期、停用和撤销；
- 被授权方不能修改或转授权；
- 参考文件类型、大小、数量、哈希去重和路径安全；
- 授权方只能读取明确关联的角色素材；
- 工作流角色选择和稳定 ID 持久化；
- 手动、定时和任务处理器的实时权限校验；
- Prompt 组装顺序；
- 旧工作流兼容；
- 使用日志版本快照；
- API 响应、审计和日志无密钥、Token、绝对路径和文件内容；
- 完整 M2 smoke 流程。

## 14. 验收案例

```text
项目 A
→ 抖音账号 A
→ 创建角色“阿杰”
→ 上传参考图片
→ 保存 Prompt V1
→ 修改生成 V2
→ 授权给项目 B 的指定两个账号
→ 项目 B 账号选择“阿杰”生成内容
→ 系统使用 V2
→ 日志记录所有者账号、消费账号和 V2 快照
→ 项目 A 撤销授权
→ 项目 B 新任务无法调用
→ 历史内容继续保留 V2 快照
→ 项目 A 回滚到 V1
→ 系统创建并启用 V3
```

当以上流程稳定运行，并通过隔离、版本、安全、兼容和执行前校验测试时，M2 验收完成。

## 15. 后续里程碑接口

M3 自动分镜可以引用 `characterId` 和执行时角色快照生成镜头角色要求。M4 视频项目和 Seedance Provider 可以读取角色视觉身份及明确授权的参考素材，但必须重新验证授权，不得绕过 M2 的角色可用性服务。
