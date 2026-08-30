# Phase 6 / M3 分镜生产发布与运维交付手册

Seedance 2.0 与私有腾讯云 COS 的生产迁移、监控、恢复和回滚见
[`SEEDANCE_COS_OPERATIONS.md`](./SEEDANCE_COS_OPERATIONS.md)。标准验收新增
`node --test test/seedance-production-smoke.test.js`；该 smoke 完全隔离，不调用真实云服务。

日期：2026-07-29
适用范围：M3 短视频策划、分镜、审核、镜头路由、素材推荐与 `READY_FOR_VIDEO` 交接

## 1. 发布结论与边界

本阶段交付从选题到 M4 只读生产清单的完整后端闭环：

```text
消费项目 + 平台账号 + 已授权角色 + 选题
→ 不可变剧本版本
→ 不可变分镜/镜头版本
→ manual 或 ai_auto 精确审核
→ 八路由确定性校验
→ 安全素材发现、排序和确认 / 需求单
→ READY_FOR_VIDEO manifest
```

M3 明确不包含：

- Seedance 或任何视频生成 Provider；
- 图片、视频、音频、数字人或字幕媒体字节生成；
- FFmpeg、转码、拼接、BGM、成片文件；
- 发布平台调用；
- 自动修改 M2 角色 Prompt、视觉身份、声音、参考素材或授权。

看到 `ai_video`、`image`、`avatar` 等路由，只表示 M4 需要执行的结构化需求，不表示媒体已经生成。

## 2. 发布前检查

### 2.1 代码和运行时

- 使用 Node.js CommonJS 项目既有运行时，不新增生产依赖；
- 确认将要发布的 commit 包含完整 M1、M2 和 M3 回归；
- 后端只能以一个进程写入目标 `DATA_DIR`；
- 停止定时任务、人工运行和其他写入流量后再迁移；
- 确认 `DATA_DIR` 位于 Web 根目录外，只对后端服务账号开放；
- 确认磁盘可同时容纳当前数据库、迁移备份和日志；
- 记录发布前 commit、数据库文件校验值、服务版本和操作人。

### 2.2 环境变量

最低环境变量：

```text
PORT=8787
DATA_DIR=<专用绝对目录>
STORYBOARD_JOB_CHECK_INTERVAL_MS=60000
AI_PROVIDER=mock|openai|deepseek|doubao
OPENAI_API_KEY=<仅在使用时设置>
DEEPSEEK_API_KEY=<仅在使用时设置>
DOUBAO_API_KEY=<仅在使用时设置>
OPENAI_MODEL=gpt-4o-mini
DEEPSEEK_MODEL=deepseek-chat
DOUBAO_MODEL=doubao-seed-1-6
AUDIT_ENABLED=true
CORS_ORIGIN=https://<前端域名>
```

`STORYBOARD_JOB_CHECK_INTERVAL_MS` 的有效范围是 `10..2147483647` 毫秒。缺失、非整数或小于 10 时使用安全默认值 60000；超过 Node 定时器上限时钳制到 2147483647，不能退化为 1 ms 热循环。

M3 没有 `SEEDANCE_API_KEY`、FFmpeg 路径、发布平台密钥或媒体输出目录要求。密钥只进入服务端环境，不进入 `.env.example` 的值、请求体、JSON 数据库、日志或前端。

### 2.3 数据与权限抽查

- 消费项目、单一平台账号和账号平台均处于启用状态；
- M3 工作流恰好绑定一个消费账号、一个目标平台和一个主角色；
- 角色跨项目/跨账号使用有当前有效的 M2 grant；
- 六个节点的主/备用模型均启用且能力匹配；
- 账号审核策略符合业务预期，默认应为 `manual`；
- 项目负责人或带 `project:admin` 的成员可以审核和 finalize；
- 普通账号运营人员不能修改审核策略、批准分镜或 finalize；
- 项目外用户不能通过资源 ID 探测视频项目、镜头、候选或清单。

## 3. 迁移操作

### 3.1 生产迁移

PowerShell 示例：

```powershell
$env:DATA_DIR = 'D:\ops-platform-data'
node server/migrate.js
```

数据库已存在时，成功结果必须包含非空 `backupPath`，且备份位于 `DATA_DIR/backups/db-<timestamp>.json`。迁移顺序固定为：备份成功 → 读取并解析 → 规范化 → 写入；任一步失败都不能被记录为成功。

输出保留 M1/M2 契约，并增加 M3 指标：

| 字段 | 含义 |
| --- | --- |
| `createdAccounts` | M1 新建的平台账号数 |
| `backfilledReferences` | M1 回填的旧工作流账号引用数 |
| `createdCharacterCollections` | 新建的 M2 角色集合数 |
| `normalizedCharacters` | 安全规范化的角色数 |
| `repairedPromptPointers` | 修复的角色 Prompt 当前指针数 |
| `createdStoryboardCollections` | 新建的十个 M3 集合数 |
| `normalizedVideoProjects` | 补 `9:16`、`DRAFT`、`manual` 安全默认值的视频项目数 |
| `repairedStoryboardPointers` | 清空的无效/跨作用域剧本、分镜或镜头指针数 |
| `backupPath` | 本次写入前管理员可见备份路径；新库可为 `null` |

首次迁移后立即再执行一次相同命令。第二次的以下八个变更计数必须全部为 `0`：

```text
createdAccounts
backfilledReferences
createdCharacterCollections
normalizedCharacters
repairedPromptPointers
createdStoryboardCollections
normalizedVideoProjects
repairedStoryboardPointers
```

若第二次仍有非零计数，停止发布，保留两个命令输出、数据库和备份，禁止继续启动写入服务。

### 3.2 隔离迁移复跑

不要用生产目录验证幂等性。可在临时目录执行：

```powershell
$m3MigrationDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ops-m3-migration-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $m3MigrationDir | Out-Null
$previousDataDir = $env:DATA_DIR
try {
  $env:DATA_DIR = $m3MigrationDir
  node server/migrate.js
  node server/migrate.js
} finally {
  $env:DATA_DIR = $previousDataDir
  Remove-Item -LiteralPath $m3MigrationDir -Recurse -Force
}
```

人工保存两次 JSON 输出，并检查第二次八个计数全部为 `0`。不要把包含真实 `backupPath` 的管理员输出复制到公开日志或工单。

### 3.3 迁移的 fail-closed 规则

- M1/M2 数据必须保持语义不变；无 M3 字段的旧工作流不补 `m3`；
- M3 集合只创建一次，错误类型（例如对象代替数组）直接失败；
- 缺失安全默认值可补齐，但未知旧状态不被猜测；
- 无效或跨视频/跨镜头指针只清为 `null`，不自动猜测“最新版本”；
- 备份、读取、JSON 解析或写入失败时禁止启动新版本服务。

## 4. 发布步骤

1. 宣布维护窗口，暂停调度器、工作流手动运行和其他写入。
2. 确认只有一个后端进程将访问目标 `DATA_DIR`。
3. 记录发布前 commit 和数据库校验值。
4. 设置服务器环境变量，执行一次生产迁移。
5. 核实备份存在且可读，保存迁移 JSON 到管理员受控记录。
6. 对同一数据再次执行迁移，确认八个变更计数均为 `0`。
7. 启动一个后端进程。
8. 执行健康检查、认证、权限和 M3 只读检查。
9. 用测试项目执行一条完整 M3 smoke，不使用真实生产素材或密钥。
10. 观察调度器、AI 执行日志、审计日志和错误率；确认无媒体/发布进程。
11. 恢复写入流量。

## 5. 验证命令与验收标准

### 5.1 发布前自动验证

在仓库根目录运行：

```powershell
npm.cmd test
npm.cmd run check
node server/smoke-test.js
git diff --check
```

全部命令必须退出码为 `0`。不得以“仅聚焦测试通过”替代完整回归。

### 5.2 隔离 smoke 应证明

- 临时 `DATA_DIR` 初始化、迁移、后端启动、登录和关闭完整成功；
- 消费项目、账号、两个已授权角色和六节点模型配置存在；
- 非银行、非面试、非简历主题动态生成；
- 至少一个镜头绑定多个角色；
- 八类路由 `ai_video`、`project_asset`、`screen_recording`、`image`、`ui_demo`、`text_animation`、`chart`、`avatar` 全覆盖；
- `manual` 策略在隔离 smoke 中需要精确人工通过；相关审核回归测试另行证明 `ai_auto` 只接受 AI 的字面量 `pass`；
- 相关素材回归测试证明候选先过滤后排序并可确认；隔离 smoke 的无候选路径为每个镜头产生结构化需求单；
- 一个镜头重生成后可回滚为新版本，其他镜头不受影响；
- 支撑角色授权撤销会阻断，恢复后可以重新审核；
- finalize 返回确定、无绝对路径、只含受控 ID 的 `READY_FOR_VIDEO` 清单；
- 清单重复读取保持一致，除 `authorizationVerifiedAt` 的既有固定值外不引入运行时随机字段；
- 临时目录中不存在视频、图片、音频、Base64 媒体、Seedance、FFmpeg、render 或 publish 产物；
- 服务子进程退出，没有孤儿进程。

初始化、迁移、服务器启动、模型执行或关闭失败时，smoke 必须先确认已启动子进程退出，再删除临时数据。若 `SIGTERM`/`SIGKILL` 抛错或等待后仍不能确认退出，禁止删除其 `DATA_DIR`，并在保留目录内写入 `smoke-cleanup-retry.json`：`stage=stop-server`、受限正整数 `processId`、状态、时间和最多 5 次尝试；记录不得包含绝对路径或敏感错误。运维人员必须先按 PID 确认/终止该本机进程，再重跑受控清理。只有进程已确认退出但目录删除失败时，记录 `stage=remove-data-dir`。不得把绝对路径复制到公开日志。

### 5.3 线上只读检查

```powershell
Invoke-RestMethod http://127.0.0.1:8787/api/health
```

随后使用受控测试账号验证：

1. 项目成员可读取视频项目列表；项目外账号得到 `403`。
2. 普通项目成员不能替未授权账号创建项目。
3. 项目管理员可读取并修改账号审核策略。
4. `GET /api/jobs/:jobId` 只返回白名单任务 DTO。
5. `GET .../manifest` 在授权、版本或状态变化后返回 `409`，不会返回旧清单。
6. `GET /api/projects/:projectId/ai-executions` 只返回格式有效的有界业务 ID、值级清理后的模型字段、固定 token 数值 schema、cost、耗时、规范 ISO 时间戳和固定安全错误分类；污染 ID/枚举/时间置空，usage 的数组、未知键和未知嵌套键不投影。API、审计和前端可见执行日志中搜索不到 API Key、Bearer、绝对/相对路径、Base64、Prompt/context、输入输出快照、Provider 原始错误或 invocation/trace/checkpoint。

## 6. 状态、审核和并发运行检查

正常状态链为：

```text
DRAFT → SCRIPT_GENERATING → SCRIPT_READY
→ STORYBOARD_GENERATING → STORYBOARD_REVIEW → STORYBOARD_APPROVED
→ ASSET_PLANNING → ASSET_REVIEW → READY_FOR_VIDEO
```

运维排障时：

- `AUTHORIZATION_REQUIRED`：检查消费项目、账号、主/配角色、grant、角色状态和过期时间；不要直接改状态绕过授权；
- `STORYBOARD_REVIEW`：检查当前 revision/剧本是否有精确通过记录，以及镜头修改是否使旧审核失效；
- `ASSET_REVIEW`：检查当前镜头版本是否恰好有一个确认素材或一个 `required` 需求单；
- `needs_validation`：重新验证候选/需求的类型、比例、事实源和受控身份；
- `needs_reconfirmation`：镜头版本已变化，必须重新发现并确认，不能手工改回 `confirmed`；
- `FAILED`：只重试失败节点；确认幂等键和已有检查点，禁止复制成功版本；
- `409`：先重新读取 `updatedAt`、storyboard revision、当前 script/shot version，再由用户决定是否重做操作。

`manual` 账号必须由管理员审核当前 revision。`ai_auto` 只有当前策略和项目快照均为自动、结构完整、AI 决定精确为 `pass`、成功任务和审核记录指向当前 storyboard/revision/script 时才自动通过。任何别名、拒绝、不确定、超时、错误或模型耗尽都应转人工。

## 7. 模型路由与 Task 8 队列检查

六节点为：

```text
video_script
storyboard_generate
shot_prompt_generate
shot_route
asset_rank
storyboard_review
```

解析优先级必须为 `node > account > project > system`，且必须使用消费项目和消费账号配置。检查每个节点的模型能力、主/备用模型、重试、超时和结构化输出设置；模型配置在排队后变化时应在调用前 fail closed。

Task 8 工作流先创建不可变队列意图 `m3.workflow.run`，其中 `executionMode` 必须是 `m3`，并包含配置的 SHA-256 `m3SnapshotId`。处理时必须：

1. 读取最新数据库；
2. 验证行为人、项目、单账号、平台、角色、工作流启用状态和快照哈希；
3. 创建或复用稳定 `videoProjectId`；
4. 只排队 Task 4 的 `video.*` 分镜任务；
5. 在每个实际 Provider 调用前再次重校验。

不允许把已经排队的 M3 工作回退成 legacy，不允许包装任务直接调用 Provider，也不允许队列时有效性替代执行时验证。

## 8. 安全与数据边界检查

M3 的公开边界只允许受控业务字段：项目/账号/视频/剧本/分镜/revision/镜头/版本/候选/需求/模型 ID、有限状态、评分、理由和时间。前端可见 AI 执行日志额外只允许格式有效且有界的 node/task/capability/config source、经过统一值级过滤的模型名称、固定数值键 usage、cost、耗时、规范时间和固定安全错误分类；字段名在白名单内也不代表其持久化值可直接返回。

以下内容不得进入 API DTO、任务结果、审核记录、审计日志、前端可见 AI 执行日志或 M4 清单：

- API Key、Authorization、Bearer/JWT、密码、private key 和其他 credential；
- 原始 Prompt、完整知识库、角色拥有方普通资产/知识、Provider 请求/响应和错误正文；
- 绝对或相对存储路径、文件字节、Buffer、Base64；
- invocation、trace、correlation、checkpoint、lease 和内部 metadata。

服务器专用 JSON repository 内部仍需使用 invocation lineage、Prompt 哈希和经过敏感键脱除/长度限制的执行快照完成幂等恢复、成本关联与最终一致性校验；该内部数据不得作为 `ai-executions` DTO 返回或进入公开导出。运维排查只使用闭合 API DTO，不直接复制底层记录。

当前 JSON repository 仅适合单进程写入。不要使用 PM2 cluster、多副本容器、多个 Windows 服务或共享盘并发写同一 `DATA_DIR`。需要高可用或水平扩展时，先迁移到具备事务与并发控制的数据库。

## 9. 回滚

### 9.1 触发条件

出现以下任一情况应停止发布并回滚：

- 迁移第二次仍产生变更；
- 迁移备份缺失、不可读或校验失败；
- 完整测试、check、隔离 smoke 或健康检查失败；
- M1/M2 旧工作流、账号或角色授权语义回归；
- 项目隔离、账号权限、角色/grant 或素材边界可被绕过；
- `READY_FOR_VIDEO` 能在旧审核、旧版本、失效授权或未确认素材下生成；
- DTO/日志泄漏路径、凭据、Prompt、字节或 Provider 原始错误；
- 发现多个进程同时写 JSON 数据库；
- M3 产生任何媒体、Seedance、FFmpeg 或发布副作用。

### 9.2 数据与应用回滚步骤

1. 立即停止调度器、写入流量和后端服务。
2. 保存故障时数据库、服务日志和发布版本，用于离线排查；不要覆盖迁移前备份。
3. 切回发布前应用 commit/构建。
4. 使用迁移输出中的首次 `backupPath`，将该备份复制回 `DATA_DIR/ops-platform-db.json`。
5. 若 M2 参考文件在维护窗口内有变化，同时恢复到与数据库备份一致的参考文件快照。
6. 确认只启动一个后端进程。
7. 执行健康检查、M1/M2 登录/账号/角色/旧工作流 smoke。
8. 只读确认审计历史可用，且没有 M3 任务继续排队或调用模型。
9. 记录回滚原因、备份校验值、恢复时间和后续修复负责人。

PowerShell 恢复示例（先人工确认两个绝对路径）：

```powershell
Copy-Item -LiteralPath 'D:\ops-platform-data\backups\db-<timestamp>.json' `
  -Destination 'D:\ops-platform-data\ops-platform-db.json' -Force
```

不要删除故障数据库；先复制到隔离、只读的事故目录。禁止用猜测的备份文件或通配符覆盖生产数据库。

## 10. M4 接手前的强制重校验

M4 可以消费的字段只有稳定受控引用：`videoProjectId`、消费项目/账号/平台、`scriptVersionId`、storyboard ID/revision/review ID、`shotId + shotVersionId`、路由需求、受控 `assetId + assetVersion` 或 `requirementSheetId`。

M4 在以下每个边界都必须重新验证，而不能只信任 M3 的旧快照：

- 读取清单时校验存储的状态哈希；
- 读取项目素材或角色参考素材前校验项目/账号/素材身份和 M2 grant；
- 创建任何 Provider 任务前校验当前 `shotId + shotVersionId`、路由和需求；
- 每次 Provider 重试/备用切换前再次校验账号、角色、grant、素材和版本；
- 合成或发布前重新确认产物仍绑定原清单版本。

任一授权撤销/过期、账号或项目停用、工作流漂移、镜头新版本、素材替换、`needs_validation` / `needs_reconfirmation` 或状态哈希变化都必须阻断。M4 不得直接读取数据库路径，不得把 `authorizationVerifiedAt` 解释为长期授权，不得静默替换为“最新”版本。

## 11. 交付验收清单

- [ ] M1/M2 旧数据和旧工作流回归通过。
- [ ] M3 迁移先备份，第二次八个变更计数全为 0。
- [ ] 9:16 与 15-180 秒边界在 API 和 UI 均有效。
- [ ] 三个差异行业动态内容互不泄漏，没有银行/面试示例默认值。
- [ ] 六节点模型解析为 `node > account > project > system`。
- [ ] `manual` / `ai_auto` 精确通过行为及失败转人工有效。
- [ ] 剧本和镜头版本不可变，回滚创建新版本。
- [ ] 八类 Shot Router 均经服务端确定性校验。
- [ ] 素材先安全过滤再 AI 排序，`needs_validation` / `needs_reconfirmation` 阻断有效。
- [ ] 多角色、跨项目和跨账号授权在排队、处理、确认、finalize 均实时重校验。
- [ ] Task 8 保存 M3 队列意图并只排 Task 4 分镜任务。
- [ ] `READY_FOR_VIDEO` 清单确定、无路径、无 Prompt、无字节，只含受控引用。
- [ ] M4 重校验契约已由后续实现方确认。
- [ ] 初始化/迁移/模型/关闭失败能够终止子进程并清理临时数据或留下有界补偿记录。
- [ ] 无 Seedance、图片/音频/视频生成、FFmpeg、成片或发布副作用。
- [ ] `npm.cmd test`、`npm.cmd run check`、隔离 smoke 和 `git diff --check` 全部通过。
