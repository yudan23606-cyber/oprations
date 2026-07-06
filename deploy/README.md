# 部署到 mypaida.com/operation

把运营中台部署到 `124.223.143.57`，通过 `mypaida.com/operation/` 访问（和现有的 `/paida` 并存）。

- 前端：静态文件，由 nginx 在 `/operation/` 下托管。
- 后端：`node server/index.js`，systemd 常驻，监听 `127.0.0.1:8787`，由 nginx 把 `/operation/api/` 反代过去。
- 前端已做子路径自适应（`src/store.js`）：本地连 `127.0.0.1:8787`，线上自动走 `/operation/api`，无需改代码。

## 前置条件（很重要）

1. **代码已推到 GitHub**：先在本地 `git push --force origin main`。服务器是 `git clone` 拉代码的。
   - 如果仓库是**私有**的，服务器 clone 需要凭据：用 GitHub Token、或加部署公钥、或临时设为公开。
2. **DNS 已就位**：`mypaida.com` 已解析到 `124.223.143.57`（你说 `/paida` 已经能访问，那就 OK）。
3. 服务器能用 `sudo`（ubuntu 用户默认可以）。

## 步骤

### 1. SSH 登录（这一步你自己来）

```bash
ssh ubuntu@124.223.143.57
```

### 2. 拉代码并跑部署脚本

```bash
git clone https://github.com/yudan23606-cyber/oprations.git /home/ubuntu/paida/operation
cd /home/ubuntu/paida/operation
bash deploy/deploy.sh
```

脚本会：检查/安装 Node 20 → 拉代码 → 建数据目录（web 根之外）→ 生成 `.env` → 装并启动 systemd 服务 `operation` → 本地健康检查。

> 之后每次更新，只要重跑 `bash deploy/deploy.sh`（它会 `git reset --hard origin/main` 并重启）。

### 3. 填真实 AI Key 并重启

```bash
nano /home/ubuntu/paida/operation/.env      # 把 OPENAI_API_KEY 换成你的真实 Key
sudo systemctl restart operation
```

（Key 只在服务器的 `.env` 里，`chmod 600`，永不进 git。我全程不接触它。）

### 4. 配 nginx 反代

把 [`deploy/nginx-operation.conf`](nginx-operation.conf) 里的三段，**粘进你现有 `mypaida.com` 的 `server { }` 块**（和 `/paida` 同一个块；用了 HTTPS 就放进 443 那个）。然后：

```bash
sudo nginx -t && sudo systemctl reload nginx
```

打开 `https://mypaida.com/operation/` 应能看到登录页。

## 部署后必做的安全项

1. **立刻改管理员密码**：初始是 `admin / admin123`，公网可见。登录后到「系统设置 / 用户管理」改掉（如当前版本没有改密入口，告诉我，我加一个）。
2. **改服务器 SSH 密码**（你之前在对话里发过明文），并建议改用 SSH 公钥登录、禁用密码登录。
3. 确认 `https://mypaida.com/operation/.env` 和 `.../operation/server/data/` **打不开**（nginx 已配 deny；数据库也放在 web 根之外的 `DATA_DIR`）。

## 排查

- 后端日志：`journalctl -u operation -n 80 --no-pager`
- 后端状态：`systemctl status operation`
- 健康检查：`curl http://127.0.0.1:8787/api/health`
- nginx 语法：`sudo nginx -t`；nginx 错误日志：`/var/log/nginx/error.log`
- 打开页面但 API 报错：多半是 nginx 的 `/operation/api/` 段没生效或顺序不对（`^~ /operation/api/` 必须在 `^~ /operation/` 之前）。
