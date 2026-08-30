# Seedance 2.0 与腾讯云 COS 运维手册

## 上线前提

使用私有 COS Bucket，禁止公共读；应用只通过短时签名 URL 提供播放。JSON 数据库只能由一个后端进程写入。

变量以 [`.env.example`](../.env.example) 为准。预检只输出布尔值：

```bash
node -e "const n=['DOUBAO_API_KEY','DEEPSEEK_API_KEY','SEEDANCE_API_KEY','SEEDANCE_MODEL_ID','TENCENT_COS_SECRET_ID','TENCENT_COS_SECRET_KEY','TENCENT_COS_BUCKET','TENCENT_COS_REGION','VIDEO_SUPPLIER_HOST_ALLOWLIST']; console.log(Object.fromEntries(n.map(k=>[k,Boolean(process.env[k])])));"
```

供应商 allowlist 只填写实际媒体官方 HTTPS 主机名，不能使用通配符、IP、localhost 或内网域名。

## COS 安全配置

- CAM 仅授予指定 Bucket 的 `projects/*/videos/*/shots/*/versions/*` 前缀所需 PutObject、HeadObject、GetObject、DeleteObject 权限。
- Bucket 私有读写；播放签名最长 600 秒。
- 设置生命周期规则，建议 1 天后清理未完成分块上传，不自动删除正式对象。
- Secret 只放受限服务端环境文件，轮换后重启单实例。

## 安装、备份与迁移

维护窗口停止写入和调度，先复制 `DATA_DIR/ops-platform-db.json` 到受限备份目录：

```bash
npm ci
node -e "const fs=require('fs'); const p=process.env.DATA_DIR+'/ops-platform-db.json'; console.log({databaseReadable:fs.existsSync(p)})"
node server/migrate-production-models.js
node server/migrate-production-models.js
```

保存首次迁移备份；第二次的五个计数必须全为 `0`。恢复时停止服务，将人工核验的备份复制回数据库并只启动一个进程。

## 验证与启动

```bash
node --test test/seedance-production-smoke.test.js
npm test
npm run check
node server/smoke-test.js
```

隔离 smoke 使用注入 fake，不访问云服务。必须报告 Mock 0、Seedance 创建 1、COS 上传 1、当前镜头资产 1、未授权播放 403、临时文件 0、子进程泄漏 0。启动后检查 `/api/health`，确认 `video_generate` 只显示 Seedance 2.0。

## 任务检查与恢复

通过授权 API/后台查看，只记录安全任务 ID、状态、尝试次数、安全错误码和时间；禁止复制底层 JSON、Provider 响应、临时/签名 URL、lease、Prompt 或凭据。

- `SUBMITTING`：等待创建/恢复，不再建相同镜头任务。
- `GENERATING`：使用既有任务 ID 继续轮询。
- `TRANSFERRING`：检查 COS/CAM/容量和 allowlist；恢复会 HEAD 校验并复用对象。
- `RETRY_PENDING`：修复配置后等待有界重试。
- `MANUAL_REQUIRED`：人工核验所有权和安全错误码，禁止直接标记成功。

撤销项目成员、账号操作权或角色授权后播放必须拒绝。删除项目先留下持久 COS 清理任务；只有 `DELETED` 表示远端已删除，其他状态必须跟踪并保留证据。

## 回滚

停止新排队和调度，停止服务，保留故障数据库与日志，回滚应用并恢复迁移前备份。已提交 Seedance 的任务不会自动消失：保留任务记录，让原版本完成/取消和清理；无法恢复时按安全任务 ID 人工处理，禁止重复创建同一镜头。已上传未域绑定对象由确定性 HEAD/清理流程接管。

回滚后运行健康检查、登录、模型目录和只读项目检查，确认无第二进程写同一 `DATA_DIR` 后恢复流量。
