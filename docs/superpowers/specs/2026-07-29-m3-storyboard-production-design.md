# M3 短视频分镜生产闭环设计

## 1. 目标

M3 在 M1 账号级 AI 编排与 M2 IP 角色授权体系之上，建立独立的短视频策划、自动分镜、镜头路由、审核与素材推荐能力。

首期只支持抖音、小红书、视频号等 9:16 短视频，目标时长为 15 至 180 秒。M3 的最终产物是状态为 `READY_FOR_VIDEO` 的可执行镜头清单，不调用 Seedance、不生成视频文件、不执行 FFmpeg。视频 Provider、视频任务队列、自动剪辑和成片资产生命周期属于 M4。

## 2. 已确认的产品原则

- 采用独立 Storyboard Domain，不把分镜数组直接塞进工作流对象；
- 一个视频项目绑定一个消费项目、一个平台账号和一个主角色；
- 镜头可以引用多个已授权角色；
- 场景、动作、台词、运镜和 Prompt 均根据本次选题动态生成；
- 支持八类镜头路由；
- 素材由系统自动检索并推荐，用户确认后才能绑定；
- 镜头采用不可变版本，支持单镜头重生成与回滚；
- 每个 AI 节点独立选择主模型和备用模型；
- 每个账号独立选择人工审核或 AI 审核后自动继续；
- M3 不改变或绕过 M2 的角色所有权、账号限制、过期、撤销和参考素材安全语义。

## 3. 范围

### 3.1 M3 包含

- 视频项目创建与管理；
- 选题输入、剧本生成、剧本确认与剧本版本；
- 结构化自动分镜；
- 镜头增删、排序、编辑、重生成、回滚；
- 多角色镜头及运行时授权重校验；
- Shot Router；
- 项目素材、产品素材与角色参考素材的安全检索；
- 候选素材排序、推荐理由与人工确认；
- 人工审核和账号级 AI 自动审核策略；
- 分镜、镜头、审核、模型调用和素材选择日志；
- 向 M4 输出已审核的固定版本镜头清单。

### 3.2 M3 不包含

- Seedance 或其他视频生成 Provider；
- 图片、视频、数字人或语音的实际生成；
- FFmpeg 拼接、字幕烧录、BGM 混合和成片；
- 发布平台接口；
- 自动修改 M2 固定角色 Prompt；
- 跨进程数据库或 PostgreSQL 迁移。

## 4. 核心领域关系

```text
Project
└── PlatformAccount
    └── Workflow
        └── VideoProject
            ├── ScriptVersion[]
            ├── Storyboard
            │   └── Shot[]
            │       ├── ShotVersion[]
            │       ├── CharacterBinding[]
            │       └── AssetCandidate[]
            └── ReviewHistory[]
```

工作流只保存稳定的 `videoProjectId` 或触发关系。视频策划、镜头版本、审核和素材候选属于独立集合，以避免工作流对象随着镜头历史无限膨胀。

## 5. 数据模型

### 5.1 VideoProject

```js
{
  id,
  projectId,
  platformAccountId,
  workflowId,
  title,
  topic,
  aspectRatio: "9:16",
  targetDurationSeconds,
  primaryCharacterId,
  status,
  currentScriptVersionId,
  storyboardId,
  reviewPolicySnapshot,
  createdBy,
  createdAt,
  updatedAt
}
```

`targetDurationSeconds` 必须为 15 至 180。账号平台必须属于首期支持的平台。主角色必须对该账号当前可用。

### 5.2 ScriptVersion

剧本版本不可变，保存结构化段落、旁白、台词、预期时长、模型和 Prompt 哈希。不得保存 API 密钥、知识库原文全集或角色参考文件路径。确认旧版本或回滚时创建新版本，不覆盖历史记录。

### 5.3 Storyboard

```js
{
  id,
  videoProjectId,
  status,
  currentRevision,
  totalDurationSeconds,
  reviewStatus,
  assetPlanningStatus,
  createdAt,
  updatedAt
}
```

### 5.4 Shot

`Shot` 只保存稳定身份、顺序和当前版本指针：

```js
{
  id,
  storyboardId,
  sequence,
  status,
  currentVersionId,
  assetConfirmationStatus,
  createdAt,
  updatedAt
}
```

排序变化不改变 `shotId`。M4 通过 `shotId + shotVersionId` 固定消费版本。

### 5.5 ShotVersion

```js
{
  id,
  shotId,
  version,
  sourceVersionId,
  durationSeconds,
  visualType,
  scene,
  action,
  camera: {
    shotSize,
    movement,
    angle
  },
  dialogue,
  voiceover,
  onScreenText,
  characterIds,
  generationPrompt,
  negativePrompt,
  transition,
  modelSnapshot,
  createdBy,
  createdAt
}
```

以上字段结构固定，但内容完全由本次选题、确认剧本、消费项目知识、平台规则和角色设定动态产生。任何行业示例都不得作为系统默认场景、动作或台词。

### 5.6 AssetCandidate

```js
{
  id,
  shotId,
  shotVersionId,
  assetSource,
  assetId,
  assetVersion,
  assetType,
  score,
  reason,
  compatibility,
  authorizationSnapshot,
  status,
  confirmedBy,
  confirmedAt
}
```

数据库只保存受控素材 ID 和版本，不保存绝对路径或文件字节。

### 5.7 ReviewHistory

保存审核类型、审核者、结果、问题列表、模型快照和关联版本。审核记录不可物理删除，不保存完整敏感 Prompt、密钥、路径或上传内容。

## 6. 状态机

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

附加终态或异常态：

```text
FAILED
CANCELLED
AUTHORIZATION_REQUIRED
```

失败只影响当前节点或当前镜头。单镜头生成失败不得抹除其他成功镜头。任何已绑定角色或素材失效时，相关镜头进入 `AUTHORIZATION_REQUIRED` 或 `ASSET_REVIEW`，不能继续成为 M4 输入。

## 7. 审核策略

每个项目账号保存独立审核策略：

- `manual`：分镜生成后必须由有权限的用户批准；
- `ai_auto`：AI 审核结果为通过时自动进入素材规划；拒绝、不确定或审核服务失败时转人工。

系统默认 `manual`。视频项目创建时保存策略快照，用户可以把当前项目临时改为更严格的人工审核，不能用项目级覆盖绕过风险结果或项目管理员权限。

AI 自动审核只决定是否继续，不替代权限校验、Schema 校验、事实校验和素材授权校验。

## 8. 镜头版本与编辑

- 镜头编辑、AI 重生成和回滚都创建新 `ShotVersion`；
- 回滚到旧版本时以旧版本为来源创建新的递增版本；
- 删除镜头为非破坏性停用；
- 调整顺序只改变 `Shot.sequence`；
- 镜头版本变化后，旧素材确认自动变成 `needs_reconfirmation`；
- 已被 M4 消费的版本保持不变，新版本不会自动替换已排队的视频任务；
- 使用乐观并发指针防止多人覆盖编辑。

## 9. 多角色授权

- 视频项目固定一个主角色；
- 每个镜头可使用主角色及多个配角；
- AI 只能从服务端提供的当前可用角色 ID 列表选择，不能生成或猜测角色 ID；
- 保存分镜、审核、编辑、重生成、回滚、检索角色素材及输出 M4 清单时都调用 M2 实时授权解析；
- 同项目跨账号角色也必须具备有效 grant；
- 任意角色失效时只阻止相关镜头和后续阶段，不修改 M2 角色数据；
- M3 不能编辑角色 Prompt、视觉身份、声音配置、参考素材或授权。

## 10. Shot Router

首期支持：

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

路由采用“AI 建议 + 服务端确定性校验”：

- 产品真实界面、准确文字和录屏优先使用 `ui_demo`、`screen_recording` 或 `text_animation`；
- 真实项目素材存在时优先推荐 `project_asset`，但不自动确认；
- 统计数据必须有消费项目事实来源，不能由模型编造；
- AI 视频只生成 M4 需求，不在 M3 调用 Provider；
- 路由结果不符合节点能力、平台规则或素材类型时拒绝保存。

## 11. 素材检索与推荐

检索范围只包括：

- 当前消费项目的项目素材；
- 当前账号可使用的产品录屏、UI 截图和模板；
- 本镜头已授权角色的 M2 参考素材。

不得读取角色拥有方项目的普通素材、知识库、账号凭据或 AI 配置。

流程：

1. 服务端按项目、账号、角色授权、类型、状态、比例、时长和文件能力确定性过滤；
2. AI 只对过滤后的安全候选集进行语义排序；
3. 保存匹配分、推荐理由和适配信息；
4. 用户选择并确认素材；
5. 没有候选项时生成结构化素材需求单；
6. M4 读取前再次验证角色、素材、项目和账号状态，不依赖 M3 旧快照直接读取文件。

## 12. AI 节点与模型编排

新增节点能力：

```text
video_script
storyboard_generate
shot_prompt_generate
shot_route
asset_rank
storyboard_review
```

模型解析优先级：

```text
当前视频项目/节点临时覆盖
→ 账号节点配置
→ 项目配置
→ 系统默认
```

每个节点支持主模型、备用模型、重试次数、超时和结构化输出。模型必须具备节点要求的能力标签。

Prompt 组装：

```text
SYSTEM
= 消费项目知识
+ 平台规则
+ 已授权角色执行快照
+ 品牌和禁用规则
+ 节点规则
+ JSON Schema

USER
= 本次选题
+ 已确认剧本
+ 当前镜头上下文
+ 用户补充要求
```

AI 输出必须经过 JSON Schema、业务枚举、角色 ID、素材 ID、时长、权限和节点能力校验后才能进入事务。有限 JSON 修复失败后按节点配置重试或切换备用模型。

## 13. 动态内容与防示例锚定

- `scene`、`action`、`dialogue`、`camera`、`onScreenText` 和生成 Prompt 均动态生成；
- Prompt 模板不得把银行、面试、办公室、简历等任何示例写成默认值；
- 测试夹具至少覆盖三个差异明显的行业，证明一个项目的场景不会泄漏到另一个项目；
- 项目知识决定事实，角色 Prompt 决定人物表达，平台规则决定节奏，本次选题和剧本决定实际画面；
- 历史分镜只能用于匿名化结构参考，不能未经授权成为其他项目的内容上下文。

## 14. API 边界

建议新增以下资源接口：

```text
GET/POST   /api/projects/:projectId/video-projects
GET/PATCH  /api/projects/:projectId/video-projects/:videoProjectId
POST       /api/projects/:projectId/video-projects/:videoProjectId/script/generate
POST       /api/projects/:projectId/video-projects/:videoProjectId/script/confirm
POST       /api/projects/:projectId/video-projects/:videoProjectId/storyboard/generate
GET        /api/projects/:projectId/video-projects/:videoProjectId/storyboard
POST       /api/projects/:projectId/video-projects/:videoProjectId/storyboard/review
POST       /api/projects/:projectId/video-projects/:videoProjectId/assets/plan
POST       /api/projects/:projectId/video-projects/:videoProjectId/finalize

POST       /api/projects/:projectId/shots
PATCH      /api/projects/:projectId/shots/:shotId
POST       /api/projects/:projectId/shots/:shotId/regenerate
POST       /api/projects/:projectId/shots/:shotId/rollback
PATCH      /api/projects/:projectId/shots/reorder
GET        /api/projects/:projectId/shots/:shotId/versions
GET        /api/projects/:projectId/shots/:shotId/asset-candidates
POST       /api/projects/:projectId/shots/:shotId/asset-confirmation

GET/PATCH  /api/projects/:projectId/accounts/:accountId/storyboard-review-policy
```

所有路由先检查消费项目权限，再查找资源；任何进入模型、素材读取或 M4 输出的路径都实时重校验账号、角色和 grant。响应使用 DTO 白名单，不返回数据库内部路径、Prompt 中的敏感上下文或文件字节。

## 15. 前端设计

新增一级入口“视频策划/分镜”，项目空间也增加同名页签。

页面包括：

- 视频项目列表与状态筛选；
- 新建视频策划向导；
- 剧本生成和确认；
- 简化时间轴与镜头卡片；
- 单镜头编辑、角色多选和版本历史；
- 单镜头重生成与回滚；
- 素材候选、评分、推荐理由和确认；
- 人工/AI 审核历史；
- 账号级审核策略设置。

前端显示项目名、账号名、角色名和素材名，不向普通用户暴露内部 ID。异步请求必须按项目、账号、视频项目和镜头分区去重，使用 session generation 防止切换项目或退出后旧响应回流。

## 16. 权限

- 项目成员：查看其有权访问的视频项目；
- 账号运营人员：创建与编辑草稿、触发生成、确认候选素材；
- 项目管理员：配置账号审核策略、批准分镜、完成最终确认；
- 超级管理员：系统模型与全局策略管理；
- 授权角色消费者：只能在授权范围内使用角色，不能修改角色资产；
- AI 自动审核不能提升用户权限。

具体权限常量在实施计划中沿用现有项目成员角色模型定义，不以仅前端隐藏按钮代替服务端校验。

## 17. 并发、错误与恢复

- 视频项目与镜头修改使用 `expectedVersionId` 或 revision 做乐观并发控制；
- AI 异步任务使用稳定 job ID、幂等键和状态机；
- 重试只重放失败节点，不重复已成功的模型调用或审核记录；
- 账号、角色、grant 或素材在排队后失效时，handler 必须在模型调用前再次拒绝；
- 事务写入失败不能留下内存缓存幻象；
- 素材候选只保存已有受控 ID，M3 不新增大文件写入；
- 错误响应使用稳定文案，不返回绝对路径、密钥、原始知识上下文或 Provider 错误正文。

## 18. M4 交接契约

只有以下条件全部满足，视频项目才能进入 `READY_FOR_VIDEO`：

- 剧本版本已确认；
- 分镜已按账号策略通过审核；
- 所有有效镜头存在固定 `shotVersionId`；
- 镜头时长总和符合目标时长容差；
- 所有角色实时授权有效；
- 需要现有素材的镜头已确认受控素材；
- AI 视频、图片、图表或数字人镜头具有结构化需求；
- 不存在 `AUTHORIZATION_REQUIRED`、`ASSET_REVIEW` 或失败镜头。

M4 获取只读生产清单，清单包含稳定 ID、版本、镜头要求和受控素材引用。M4 在真正读取参考素材或调用 Provider 前仍需再次调用 M2/M3 可用性校验。

## 19. 测试与验收

必须覆盖：

- 9:16、15 至 180 秒边界；
- 项目、账号和角色隔离；
- 多角色授权、撤销、过期和同项目跨账号限制；
- 三个不同行业的动态内容，防止银行面试示例锚定；
- 结构化输出与非法角色/素材 ID 拒绝；
- 八类 Shot Router；
- 人工审核与账号级 AI 自动审核；
- 单镜头编辑、重生成、排序、版本和回滚；
- 素材安全过滤、AI 排序和人工确认；
- 镜头变化后素材重新确认；
- 排队后授权撤销不调用模型；
- 模型主备切换、幂等和执行日志；
- 项目/会话切换后的前端旧请求隔离；
- M4 交接清单只包含稳定版本和受控引用；
- 旧 M1/M2 工作流继续通过；
- M3 无 Seedance、FFmpeg 或视频文件输出。

核心验收流程：

```text
选择项目、账号、主角色和选题
→ 动态生成并确认剧本
→ 自动生成结构化分镜
→ 部分镜头选择多个已授权角色
→ 按账号策略人工或 AI 审核
→ Shot Router 分类
→ 安全检索并推荐素材
→ 用户逐镜头确认
→ 单镜头重生成并保留历史版本
→ 授权、时长、素材与审核检查全部通过
→ READY_FOR_VIDEO
```

## 20. 实施前置条件

M3 依赖 M2 的角色访问解析、项目删除级联、执行快照脱敏、工作流账号校验和素材补偿清理保持发布级可靠。若 M2 最终复审仍有影响授权、Prompt 快照、调度或文件补偿的阻断项，M3 可以完成设计和实施计划，但不得在这些不变量之上发布运行链路。

