# Seedance 2.0 与腾讯云 COS 运维手册

本文命令以生产固定路径为准：应用 `/home/ubuntu/paida/operation`、数据 `/home/ubuntu/operation-data`、受限备份 `/home/ubuntu/operation-backup/pre-seedance`、systemd 服务 `operation`。JSON 数据库只能由一个后端进程写入。

## 1. 上线前安全预检

COS Bucket 必须私有读写；媒体只经授权 API 返回的短时签名 URL 播放。变量以 [`.env.example`](../.env.example) 为准。下列预检只输出布尔值，不输出变量内容：

```bash
cd /home/ubuntu/paida/operation
set -a
. ./.env
set +a
node -e "const n=['DOUBAO_API_KEY','DEEPSEEK_API_KEY','SEEDANCE_API_KEY','SEEDANCE_MODEL_ID','TENCENT_COS_SECRET_ID','TENCENT_COS_SECRET_KEY','TENCENT_COS_BUCKET','TENCENT_COS_REGION','VIDEO_SUPPLIER_HOST_ALLOWLIST']; console.log(Object.fromEntries(n.map(k=>[k,Boolean(process.env[k])])));"
```

所有值必须为 `true`。供应商 allowlist 只填写实际媒体官方 HTTPS 主机名，不能使用通配符、IP、localhost 或内网域名。

CAM 仅授予指定私有 Bucket 的 `projects/*/videos/*/shots/*/versions/*` 前缀所需 PutObject、HeadObject、GetObject、DeleteObject 权限。Bucket 生命周期只清理 1 天前未完成的分块上传，不自动删除正式对象。Secret 只保存在权限 `600` 的服务端 `.env`，轮换后重启单实例。

## 2. 停止、备份、安装与恢复

进入维护窗口后停止排队、停止服务并确认已停止：

```bash
sudo systemctl stop operation
sudo systemctl is-active --quiet operation; test $? -ne 0
sudo install -d -m 700 -o ubuntu -g ubuntu /home/ubuntu/operation-backup/pre-seedance
install -m 600 /home/ubuntu/operation-data/ops-platform-db.json /home/ubuntu/operation-backup/pre-seedance/ops-platform-db.json
tar --exclude=.env --exclude=node_modules -C /home/ubuntu/paida -czf /home/ubuntu/operation-backup/pre-seedance/application.tar.gz operation
node -e "const fs=require('fs'); console.log({databaseBackup:Boolean(fs.statSync('/home/ubuntu/operation-backup/pre-seedance/ops-platform-db.json').size),applicationBackup:Boolean(fs.statSync('/home/ubuntu/operation-backup/pre-seedance/application.tar.gz').size)})"
cd /home/ubuntu/paida/operation
npm ci
```

恢复固定备份时保持服务停止，并先保存故障数据库用于调查：

```bash
sudo systemctl stop operation
install -m 600 /home/ubuntu/operation-data/ops-platform-db.json /home/ubuntu/operation-backup/pre-seedance/failed-ops-platform-db.json
install -m 600 /home/ubuntu/operation-backup/pre-seedance/ops-platform-db.json /home/ubuntu/operation-data/ops-platform-db.json
node -e "const fs=require('fs'); JSON.parse(fs.readFileSync('/home/ubuntu/operation-data/ops-platform-db.json','utf8')); console.log({databaseRestored:true})"
```

不要从 backups 目录猜测恢复点；只使用本次维护窗口固定保存并核验过的文件。

## 3. 迁移必须执行两次

服务保持停止。两次完整输出写入受限文件，不进入公开日志；第二次必须验证五个变更计数全为 `0`：

```bash
cd /home/ubuntu/paida/operation
set -a
. ./.env
set +a
umask 077
node server/migrate-production-models.js > /home/ubuntu/operation-backup/pre-seedance/migration-first.json
node server/migrate-production-models.js > /home/ubuntu/operation-backup/pre-seedance/migration-second.json
node -e "const fs=require('fs'); const r=JSON.parse(fs.readFileSync('/home/ubuntu/operation-backup/pre-seedance/migration-second.json','utf8')); const k=['createdModels','removedMockModels','migratedRoutes','migratedPrimaryRefs','migratedFallbackRefs']; const c=Object.fromEntries(k.map(x=>[x,Number(r[x])])); console.log({ok:r.ok===true,counts:c,allZero:k.every(x=>c[x]===0)}); if(r.ok!==true||!k.every(x=>c[x]===0)) process.exit(1)"
```

`allZero` 必须为 `true`。首次迁移文件中的 `backupPath` 是精确回滚点，但不得复制到公开工单或日志。

## 4. 验证、启动、重启与状态

```bash
cd /home/ubuntu/paida/operation
node --test test/seedance-production-smoke.test.js
npm test
npm run check
node server/smoke-test.js
sudo systemctl start operation
sudo systemctl is-active --quiet operation && echo '{"serviceActive":true}'
curl -fsS -o /dev/null -w '{"healthHttp":%{http_code}}\n' http://127.0.0.1:8787/api/health
```

隔离 smoke 不访问云服务，必须报告 Mock 0、Seedance 创建 1、COS 上传 1、当前镜头资产 1、撤权后播放 403、临时文件 0、子进程泄漏 0。

安全重启与状态检查：

```bash
sudo systemctl restart operation
sudo systemctl is-active --quiet operation && echo '{"serviceActive":true}'
sudo systemctl show operation --property=ActiveState,SubState,NRestarts --no-pager
curl -fsS -o /dev/null -w '{"healthHttp":%{http_code}}\n' http://127.0.0.1:8787/api/health
```

不得使用会打印 Environment、命令行 Secret、完整数据库或完整 Provider 响应的检查命令。

## 5. 两套状态机必须分开检查

`videoGenerationTasks` 的合法状态是 `SUBMITTING`、`GENERATING`、`TRANSFERRING`、`CANCEL_REQUESTED`、`SUCCEEDED`、`FAILED`、`CANCELLED`。它没有 `RETRY_PENDING` 或 `MANUAL_REQUIRED`；可恢复任务通过 `nextPollAt` 和安全错误码继续调度。

`cosCleanupTasks` 是另一套状态机：`RETRY_PENDING`、`CLAIMED`、`DELETED`、`MANUAL_REQUIRED`。只有 `DELETED` 表示远端对象已确认删除。

以下只输出计数和安全状态，不输出 Provider Task ID、lease、对象键、URL、Prompt 或凭据：

```bash
cd /home/ubuntu/paida/operation
set -a; . ./.env; set +a
node -e "const fs=require('fs'); const d=JSON.parse(fs.readFileSync(process.env.DATA_DIR+'/ops-platform-db.json','utf8')); const count=(a)=>Object.fromEntries([...new Set(a.map(x=>String(x.status||'UNKNOWN')))].sort().map(s=>[s,a.filter(x=>String(x.status||'UNKNOWN')===s).length])); console.log({videoGenerationTasks:count(d.videoGenerationTasks||[]),cosCleanupTasks:count(d.cosCleanupTasks||[])})"
```

`SUBMITTING` 等待创建或恢复，不得为同一镜头重复建任务；`GENERATING` 继续轮询既有任务；`TRANSFERRING` 检查 COS/CAM、容量和 allowlist，恢复会 HEAD 校验并复用对象。`FAILED` 只依据安全错误码排障。`RETRY_PENDING` 等待有界重试；`MANUAL_REQUIRED` 必须人工核验所有权后处理，禁止直接改成成功。

## 6. 播放授权、撤权与删除验收

使用一次性测试项目和测试运营账号。命令只打印 HTTP 状态；`OPERATOR_TOKEN` 和 ID 只留在当前受限 shell，不写入历史或工单：

```bash
curl -sS -o /dev/null -w '{"authorizedPlaybackHttp":%{http_code}}\n' -H "Authorization: Bearer $OPERATOR_TOKEN" "https://mypaida.com/operation/api/projects/$PROJECT_ID/video-assets/$ASSET_ID/playback"
```

首次必须为 `200`。随后在后台撤销同一测试用户的项目成员资格或账号操作员授权，再执行完全相同请求，必须为 `403`。这是实时撤权验证，不可用一个从未授权的用户代替。测试完成后恢复授权或删除测试项目。

超级管理员删除测试项目：

```bash
curl -sS -o /dev/null -w '{"projectDeleteHttp":%{http_code}}\n' -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" "https://mypaida.com/operation/api/projects/$PROJECT_ID"
```

应返回 `200`。等待 durable cleanup 后，仅核验该项目清理任务的安全状态计数：

```bash
cd /home/ubuntu/paida/operation
set -a; . ./.env; set +a
PROJECT_ID="$PROJECT_ID" node -e "const fs=require('fs'); const d=JSON.parse(fs.readFileSync(process.env.DATA_DIR+'/ops-platform-db.json','utf8')); const a=(d.cosCleanupTasks||[]).filter(x=>x.projectId===process.env.PROJECT_ID); console.log({cleanupTasks:a.length,deleted:a.filter(x=>x.status==='DELETED').length,pending:a.filter(x=>['RETRY_PENDING','CLAIMED'].includes(x.status)).length,manualRequired:a.filter(x=>x.status==='MANUAL_REQUIRED').length})"
```

验收条件是 `cleanupTasks === deleted`、`pending === 0`、`manualRequired === 0`。再通过腾讯云控制台按固定项目前缀核验对象数为 0；不要在 shell 打印对象键或签名 URL。

## 7. 回滚与已提交任务语义

回滚先停止新排队和调度，再停止服务，保存故障数据库，恢复第 2 节固定备份和上一版应用，最后只启动一个进程并重新执行健康、登录、模型目录和只读项目检查。

已经提交给 Seedance 的任务不会随应用回滚或数据库恢复自动消失。不得为相同镜头版本重新创建任务：保留故障数据库作为任务归属证据，由兼容版本继续轮询/取消并完成 COS 转存或清理；若旧版本无法恢复，则只按内部安全任务 ID 在受控后台人工处理。已上传但尚未绑定的 COS 对象由确定性 HEAD/持久清理流程接管，不得手工把任务标为 `SUCCEEDED`，也不得删除清理证据。

恢复完成后：

```bash
sudo systemctl start operation
sudo systemctl is-active --quiet operation && echo '{"serviceActive":true}'
curl -fsS -o /dev/null -w '{"healthHttp":%{http_code}}\n' http://127.0.0.1:8787/api/health
```
