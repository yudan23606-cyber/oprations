# 生产模型目录与 Seedance 2.0 视频生成接入设计

**日期：** 2026-08-25  
**状态：** 待用户终审
**范围：** 移除生产 Mock、接入豆包文本模型、接入 Seedance 2.0 镜头视频生成

## 1. 背景与目标

平台已经具备项目、平台账号、角色、工作流、分镜、镜头路由、素材确认和节点级模型选择能力，但生产模型目录仍包含 Mock，`video_generate` 也尚未形成真实的 Seedance 异步调用闭环。

本次交付目标：

1. 生产模型目录、管理员设置和模型选择器不再出现 Mock。
2. 文本、推理和审核阶段可以选择豆包模型，并以 DeepSeek 作为可配置备用模型。
3. `video_generate` 阶段只能选择具备 `video_generation` 能力的 Seedance 2.0 模型。
4. 每个镜头独立提交、查询、恢复、重试和审核，不因单镜头失败重做整条视频。
5. API Key、供应商原始响应、内部调用标识和本地路径不进入前端 DTO。
6. Seedance 结果在供应商保留期内转存到腾讯云 COS，平台不依赖临时视频 URL。

## 2. 非目标

- 本期不接入其他视频供应商。
- 本期不实现完整非线性剪辑器或成片合成能力。
- 本期不自动发布生成视频。
- 本期不允许 Seedance 失败后回退到文本模型、Mock 或其他能力不匹配模型。
- 本期不在网页保存或展示任何 API Key。

## 3. 方案选择

采用独立 `SeedanceVideoProvider`，接入现有 Shot Router、M3 视频任务队列和执行日志体系。

不复用文本模型网关。文本生成是同步聊天调用，而 Seedance 视频生成是“创建任务 → 查询状态 → 获取结果”的异步协议；混用会导致状态、幂等、恢复、重试和计费语义不清。

暂不拆分独立微服务。现阶段沿用当前 Node 服务与持久任务队列，保留以后把 `VideoGenerationProvider` 移出进程的接口边界。

## 4. 模型目录与生产迁移

### 4.1 生产模型

生产目录至少包含：

- 豆包文本模型：`text_generation`、`reasoning`、`review`。
- DeepSeek Chat：`text_generation`、`reasoning`、`review`。
- DeepSeek Reasoner：`text_generation`、`reasoning`、`review`。
- Seedance 2.0：`video_generation`。

豆包和 Seedance 的实际 Model ID 或 Endpoint ID 均来自服务器环境变量，不在源码中固化会随供应商变更的标识。

### 4.2 Mock 处理

- 从生产 `aiModels` 删除 Mock 模型记录。
- 把生产 `modelRoutes` 中的 Mock 路由改为豆包；不可用时按配置回退 DeepSeek。
- 扫描项目、账号和工作流节点中的 Mock 模型引用：主模型替换为豆包，备用模型替换为 DeepSeek。
- 删除前验证所有受控引用均已迁移；存在未知引用时迁移失败并回滚。
- 历史执行日志不改写，保留当时使用 Mock 的事实记录。
- 测试夹具与测试传输层继续保留 Mock，但生产 API 不允许新增 Mock 模型或切回 Mock 模式。

## 5. 配置与安全边界

服务器环境变量：

```text
DOUBAO_API_KEY
DOUBAO_MODEL
DOUBAO_BASE_URL=https://ark.cn-beijing.volces.com/api/v3

SEEDANCE_API_KEY
SEEDANCE_MODEL_ID
SEEDANCE_BASE_URL=https://ark.cn-beijing.volces.com/api/v3

TENCENT_COS_SECRET_ID
TENCENT_COS_SECRET_KEY
TENCENT_COS_BUCKET
TENCENT_COS_REGION
```

若豆包与 Seedance 使用同一方舟 API Key，可由部署环境将两个变量配置为同一密钥；业务代码仍保持用途分离，便于未来独立轮换权限。

前端只获得：模型 ID、显示名称、供应商、能力、启停状态和安全成本摘要。不得返回密钥、Authorization、原始请求/响应、供应商追踪 ID、内部幂等键或绝对路径。

## 6. Seedance Provider 接口

```text
VideoGenerationProvider
├── createTask(input) -> providerTaskId
├── getTask(providerTaskId) -> normalized status/result
└── cancelTask(providerTaskId) -> normalized result

SeedanceVideoProvider implements VideoGenerationProvider
```

`createTask` 输入是闭合结构：

- `shotId`、`shotVersionId`
- `prompt`
- 经授权的参考图片、视频或音频 URL
- 目标比例、时长、分辨率和水印策略
- 受控用户标识

只有 Provider 内部知道火山方舟请求格式。领域服务只处理统一状态，不依赖供应商字段。

## 7. 异步状态机

镜头视频任务状态：

```text
QUEUED
→ SUBMITTING
→ GENERATING
→ TRANSFERRING
→ SUCCEEDED

任意执行态 → FAILED
任意未完成态 → CANCELLED
```

规则：

- 同一 `shotVersionId + modelId + controlled input hash` 生成稳定幂等键。
- 已取得 `providerTaskId` 后重试不得再次创建供应商任务。
- 服务重启后恢复 `SUBMITTING` 和 `GENERATING` 任务。
- 查询使用有界指数退避和随机抖动，不进行无限热轮询。
- Seedance 返回成功后先进入 `TRANSFERRING`；只有 COS 对象校验和资产事务均成功后才进入 `SUCCEEDED`。
- 仅任务拥有者租约可写状态，过期租约允许安全接管。
- 成功结果必须与当前镜头版本、角色授权、模型路由和素材身份重新校验后才能落库。
- 上游镜头版本变化时，旧任务结果只能作为历史记录，不得覆盖当前镜头。

## 8. 数据模型

在现有视频任务记录上补充或规范以下字段：

```text
provider
modelId
providerTaskId
idempotencyKey
inputHash
status
attemptCount
pollCount
nextPollAt
leaseToken
leaseExpiresAt
resultAssetId
storageProvider
storageBucket
storageObjectKey
contentHash
contentType
contentLength
safeErrorCode
safeErrorMessage
submittedAt
completedAt
```

供应商原始响应不得整体持久化。只保存完成恢复、审计、计费和排错所需的受控字段。

## 9. 腾讯云 COS 视频资产

### 9.1 存储原则

- COS Bucket 必须为私有读写，不开放永久公网访问。
- Seedance 返回的 `video_url` 仅作为一次性转存源，不作为平台资产地址。
- 数据库只保存受控 COS 身份和媒体元数据，不保存签名 URL。
- 前端播放时由后端签发短期只读 URL，默认有效期 10 分钟。
- 本地磁盘只作为受限临时区；上传并校验成功后立即删除临时文件。

对象键采用不可猜测且稳定的层级：

```text
projects/{projectId}/videos/{videoProjectId}/shots/{shotId}/versions/{shotVersionId}/{sha256}.mp4
```

相同内容哈希和镜头版本重复恢复时复用同一对象，不重复上传或新增资产记录。

### 9.2 转存流程

```text
Seedance SUCCEEDED
→ 校验下载域名和重定向
→ 流式下载到受限临时文件
→ 校验文件头、MIME、大小、时长和 SHA-256
→ 分片或普通上传 COS
→ COS HEAD 校验长度和自定义哈希元数据
→ 原子创建/关联项目视频资产
→ 删除临时文件
→ 镜头任务 SUCCEEDED
```

下载必须使用域名白名单、HTTPS、连接/总时长超时、最大字节数和最大重定向次数，防止供应商 URL 被利用进行 SSRF。不得把完整临时 URL、查询参数或响应头写入日志。

若下载、校验或上传失败，任务保持 `TRANSFERRING` 或进入可重试失败状态；恢复时先查询 COS 对象和资产记录，再决定继续上传，禁止再次调用 Seedance。

### 9.3 权限与访问

- COS 凭据只存在服务器环境变量；优先使用限制到目标 Bucket/前缀的腾讯云 CAM 子账号或角色。
- 上传服务只能写入受控项目前缀；签名服务只能读取当前用户有权访问的资产。
- 生成播放 URL 前实时校验项目成员、账号访问、角色授权和资产状态。
- API 返回 `assetId`、安全媒体元数据和临时播放 URL，不返回 SecretId、SecretKey、Bucket 内部管理信息或本地路径。

### 9.4 生命周期与删除

- COS 开启不完整分片上传自动清理规则。
- 正式视频默认长期保存；具体归档策略以后按项目配置，不在本期自动转低频或删除。
- 项目/镜头/资产删除先写入持久化清理任务，再删除 COS 对象；COS 删除失败不得谎报清理完成。
- 清理任务保存受控对象身份、重试次数和安全错误码，不保存凭据或签名 URL。
- 若启用 COS 版本控制，清理流程需要删除受控版本或按保留策略记录残留版本。

## 10. 任务输入与角色一致性

Seedance Prompt 由以下信息在服务端组装：

```text
当前 ShotVersion
+ 角色 Visual Identity
+ 当前有效参考素材
+ 场景与动作
+ 摄影语言
+ 项目视觉规则
+ 平台比例与时长要求
```

所有场景、动作和镜头内容来自当前选题与分镜，禁止写死银行、整理简历等示例场景。

角色参考素材必须通过现有项目/账号授权、资产身份、版本和比例校验。授权失效、素材变化或角色版本变化时，任务在提交前失败关闭。

## 11. Shot Router 与工作流

- `visual_type=ai_video` 路由到 Seedance。
- 其他类型继续使用项目素材、图片、录屏、文字动画、图表或数字人路径。
- `video_generate` 节点模型选择器只显示 `video_generation` 能力模型。
- 新工作流继承账号的视频阶段配置；单工作流可以覆盖。
- 若没有可用 Seedance 模型，节点显示“视频模型未配置”，禁止进入队列。

## 12. 前端交互

镜头卡片显示：

- Seedance 模型名称
- 排队、提交、生成、成功、失败或取消状态
- 生成进度摘要
- 安全错误信息
- 重新生成、取消、查看结果按钮

重新生成只创建当前镜头的新版本/新任务。按钮必须受项目状态、账号操作权、角色授权和单任务运行状态门控，防止重复提交。

## 13. 错误处理

错误分为：

- 配置错误：缺少 Key、Base URL 或 Model ID，直接失败，不提交任务。
- 权限错误：项目/账号/角色/素材授权变化，失败关闭。
- 参数错误：提示词、比例、时长或素材组合不受支持，标记不可自动重试。
- 限流与临时服务错误：按上限自动重试并记录下一次时间。
- 内容安全拒绝：保留安全错误码，进入人工处理，不自动改写提示词后重复消费。
- 结果过期或下载失败：在供应商保存期限内有界重试，超时后要求人工重新生成。
- COS 错误：保留 Seedance 任务关联并仅重试转存；不得重新创建视频生成任务或重复计费。

前端错误信息不得包含供应商响应正文、密钥、路径或内部追踪标识。

## 14. 测试策略

### 单元测试

- Seedance 请求构造与响应归一化。
- 状态映射、退避、幂等键和错误分类。
- 模型能力过滤及 Mock 生产拒绝。
- Prompt 不含硬编码业务场景。

### 集成测试

- 创建任务、查询生成中、成功、失败和取消。
- 创建成功后领域事务失败，恢复时不重复调用供应商。
- 服务重启后恢复未完成任务。
- 上游版本、模型、角色授权或资产发生变化时失败关闭。
- 两个并发 worker 不重复认领或计费。
- 单镜头重生成不影响其他镜头。
- Seedance 成功后流式转存 COS，HEAD 校验通过才发布资产。
- COS 上传成功但数据库事务失败时，恢复复用原对象且不重复调用 Seedance。
- 下载域名、重定向、文件头、大小、时长或哈希异常时失败关闭。
- 短期签名 URL 只对实时有权用户签发，过期后不可继续使用。
- 项目删除时 COS 清理失败留下持久化重试任务。

### 生产验证

- 备份数据库后执行幂等迁移，第二次运行计数为零。
- 确认生产模型目录无 Mock。
- 豆包执行一次最小真实文本调用。
- Seedance 执行一次低成本、短时长、无真人素材的真实视频任务。
- 验证结果已进入私有 COS、短期签名 URL 可播放且过期失效。
- 验证任务完成、API DTO 无密钥、签名查询参数、内部标识和路径，服务无遗留子进程或临时文件。

## 15. 部署与回滚

部署顺序：

1. 校验方舟和 COS 必需环境变量，只输出是否配置，不输出值。
2. 备份应用和数据库。
3. 部署 Provider、任务处理器、API 和前端。
4. 执行 Mock → 豆包/DeepSeek/Seedance 幂等迁移。
5. 运行语法检查、完整测试、迁移双跑和服务 smoke。
6. 启动服务并执行一次受控真实调用，确认结果转存 COS 后可通过短期签名 URL 读取。

回滚时恢复应用版本和迁移前数据库。已提交到 Seedance 的供应商任务不得因应用回滚重复创建；恢复版本必须能够保留或安全忽略这些任务记录。

## 16. 验收标准

1. 生产模型目录、管理员设置和所有模型选择器均无 Mock。
2. 管理 API 拒绝新增 Mock 或切换 Mock 模式。
3. 豆包真实文本调用成功，DeepSeek 可作为备用模型。
4. `video_generate` 只能选择 Seedance 2.0。
5. 一个审核通过的 AI 视频镜头可创建 Seedance 任务并最终取得视频结果。
6. 任务失败、重启或重试不会重复提交、重复计费或覆盖新镜头版本。
7. 可单独重新生成一个镜头，其他镜头保持不变。
8. API 和日志不泄露密钥、原始供应商响应、内部标识或路径。
9. 完整自动化测试、语法检查、迁移双跑和生产 smoke 全部通过。
10. Seedance 临时结果成功转存私有 COS，数据库不依赖供应商临时 URL。
11. COS 上传或资产事务失败可恢复，且不会重复生成视频或重复计费。
12. 未授权用户不能获得播放签名，签名 URL 到期后失效。
