# M2 角色中心交付说明

日期：2026-07-29

## 交付范围

本阶段完成角色资产、不可变 Prompt 版本、参考图片/视频、跨项目账号级授权、工作流选择与运行时重校验、使用快照、迁移和隔离 smoke。M1 平台账号、AI 编排及无角色工作流保持兼容；没有新增运行时依赖。

## 发布步骤

1. 停止后端写入并备份整个 `DATA_DIR`。
2. 确认只会启动一个后端进程，且 `DATA_DIR` 不在 Web 根目录内。
3. 设置 `deploy/operation.env.example` 中列出的环境变量。
4. 执行 `node server/migrate.js`，保存输出的 `backupPath`。
5. 再执行一次迁移，确认 `createdAccounts`、`backfilledReferences`、`createdCharacterCollections`、`normalizedCharacters`、`repairedPromptPointers` 均为 `0`。
6. 在 Linux 部署机执行下列验证命令：

   ```bash
   npm test
   npm run check
   node server/smoke-test.js
   git diff --check
   ```

   Windows PowerShell 本地验证可将前两条分别替换为 `npm.cmd test` 和 `npm.cmd run check`；`node` 与 `git` 命令不变。

7. 启动单进程后端并检查 `/api/health`。

迁移会在写入前创建数据库备份。回滚时停止服务，将首次迁移的备份恢复为 `DATA_DIR/ops-platform-db.json`，确保参考文件目录与恢复时间点匹配，再启动并复查健康状态。旧工作流不会被补写角色字段。

## Smoke 覆盖

`node server/smoke-test.js` 自行创建临时 `DATA_DIR` 和随机本机端口，启动独立后端后覆盖：

- 角色拥有项目与消费项目，以及拥有账号、两个获授权消费账号和一个受限账号；
- Prompt V1、V2、参考文件上传与授权后读取；
- 授权精确限制两个账号，第三账号不可见；
- 消费项目创建并执行角色工作流，使用记录固定为 V2；
- 数据库、JSON API 和服务日志不含注入的密钥、上传 Base64 或临时绝对路径；
- 撤销授权后，同一工作流的新执行在运行时被阻止；
- 从 V1 回滚生成不可变 V3；
- 无论初始化或业务流程在哪一步失败，都先请求子进程退出；超时后升级为强制终止并确认退出。启动阶段的 `child error` 视为未产生可等待进程；其他终止错误不会跳过目录删除，而会与原始错误、删除错误合并报告。

该脚本不读取、不写入、不清理真实工作区的数据库。

## 安全与兼容确认

- 项目、账号、角色和参考文件按请求实时校验；授权过期、撤销、账号停用或角色停用后失败关闭。
- 被授权方只能读和执行，不能修改角色、Prompt、参考文件或继续授权。
- API Key、Authorization、token、password、credential、private key、绝对路径和上传字节不会进入角色数据库、审计/执行日志或 JSON API。
- Prompt 版本只追加；并发更新使用 `expectedCurrentVersionId`，回滚创建新版本。
- 旧 M1 工作流没有 `characterId` 时继续执行，不创建角色使用记录。
- JSON repository 仅支持单进程写入；多实例和数据库级并发控制留待 PostgreSQL 阶段。

## 文件限制与环境变量

支持 PNG、JPEG、WebP、MP4、WebM。硬上限为每角色 20 个有效参考文件、每张图片 10 MiB、每个视频 100 MiB；下列环境变量可以降低限制：

```text
CHARACTER_REFERENCE_MAX_ACTIVE
CHARACTER_REFERENCE_IMAGE_MAX_BYTES
CHARACTER_REFERENCE_VIDEO_MAX_BYTES
```

`DATA_DIR` 保存 JSON 数据库、迁移备份和参考文件。其余 M1 Provider、模型、审计和 CORS 变量继续有效，详见 `deploy/operation.env.example`。

## 后续边界

M3 可以基于稳定 `characterId` 和执行时快照生成分镜，但不得改变 M2 授权语义。M4 Provider/视频生成可以在再次通过 M2 授权校验后读取视觉身份与参考文件；不得直接依赖数据库相对路径或绕过撤销、过期及账号限制。
