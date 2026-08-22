#!/usr/bin/env bash
# 运营中台一键部署 —— 在服务器上以 ubuntu 用户运行： bash deploy/deploy.sh
# 只做「和服务器打交道」的事：装 Node、拉代码、起后端常驻服务、本地自检。
# nginx 反代要手动粘一段（见最后提示），因为要并入你已有的 mypaida.com 配置，自动改有风险。
set -euo pipefail

# ===== 可按需修改 =====
REPO_URL="https://github.com/yudan23606-cyber/oprations.git"
APP_DIR="/home/ubuntu/paida/operation"     # 代码目录 = nginx 的 /operation 静态根
DATA_DIR="/home/ubuntu/operation-data"     # 数据库/备份，放在 web 根之外（不被 nginx 当静态文件暴露）
SERVICE="operation"
PORT="8787"

echo "==> 1/6 检查 Node"
if ! command -v node >/dev/null 2>&1; then
  echo "    未装 Node，安装 Node 20 LTS…"
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
NODE_BIN="$(command -v node)"
echo "    Node: $("$NODE_BIN" -v) @ $NODE_BIN"

echo "==> 2/6 拉取代码到 $APP_DIR"
sudo mkdir -p "$(dirname "$APP_DIR")"
sudo chown -R "$USER":"$USER" "$(dirname "$APP_DIR")"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch --all
  git -C "$APP_DIR" reset --hard origin/main
else
  git clone "$REPO_URL" "$APP_DIR"
fi

echo "==> 3/6 数据目录 $DATA_DIR（web 根之外）"
mkdir -p "$DATA_DIR"

echo "==> 4/6 .env（密钥文件，不进 git、chmod 600）"
if [ ! -f "$APP_DIR/.env" ]; then
  cat > "$APP_DIR/.env" <<EOF
PORT=$PORT
DATA_DIR=$DATA_DIR
AI_PROVIDER=openai
OPENAI_API_KEY=在这里填你的真实Key
CORS_ORIGIN=https://mypaida.com
EOF
  chmod 600 "$APP_DIR/.env"
  echo "    已生成 $APP_DIR/.env —— 稍后请编辑填入真实 OPENAI_API_KEY！"
else
  echo "    已存在 .env，跳过（不覆盖你的密钥）"
fi

echo "==> 5/6 安装并启动 systemd 服务 $SERVICE"
sudo tee /etc/systemd/system/$SERVICE.service >/dev/null <<EOF
[Unit]
Description=运营中台后端 (operation)
After=network.target

[Service]
Type=simple
User=$USER
WorkingDirectory=$APP_DIR
EnvironmentFile=-$APP_DIR/.env
ExecStart=$NODE_BIN server/index.js
Restart=on-failure
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE"
sudo systemctl restart "$SERVICE"
sleep 2
sudo systemctl --no-pager --lines=8 status "$SERVICE" || true

echo "==> 6/6 本地自检"
if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null; then
  echo "    后端健康检查 OK（http://127.0.0.1:$PORT/api/health）"
else
  echo "    后端未就绪，排查： journalctl -u $SERVICE -n 50 --no-pager"
fi

cat <<TIP

============ 还剩两步（手动） ============
1) 编辑密钥并重启：
     nano $APP_DIR/.env      # 填真实 OPENAI_API_KEY
     sudo systemctl restart $SERVICE

2) 配 nginx（把 deploy/nginx-operation.conf 的内容粘进 mypaida.com 的 server{} 里）：
     sudo nano /etc/nginx/...   # 你现有 mypaida.com 的站点文件
     sudo nginx -t && sudo systemctl reload nginx

完成后访问：  https://mypaida.com/operation/

⚠️ 安全：初始管理员是 admin / admin123，公网可见，登录后请立刻改密码！
=========================================
TIP
