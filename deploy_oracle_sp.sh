#!/usr/bin/env bash
# ==============================================================================
# Ashes of War — Instalador Automático Oracle Cloud Free Tier (São Paulo - GRU)
# Instala: Node.js 22 LTS + Git + Caddy (HTTPS/WSS automático) + Systemd Service
# Compatível com: Ubuntu 22.04 / 24.04 (ARM64 Ampere A1 ou AMD64 E2.Micro)
# ==============================================================================
set -euo pipefail

REPO_URL="https://github.com/ZueraS2/ashes-of-war-server.git"
APP_DIR="/opt/ashes-of-war-server"

echo "================================================================"
echo "  ASHES OF WAR — Setup Servidor MMO (Oracle Cloud São Paulo)"
echo "================================================================"

if [ "$EUID" -ne 0 ]; then
  echo "Execute com sudo: sudo bash deploy_oracle_sp.sh"
  exit 1
fi

# 1. Pergunta opcional por DATABASE_URL (PostgreSQL do Render) e domínio
echo ""
echo "[1/7] Configuração Inicial"
if [ -z "${DATABASE_URL:-}" ]; then
  read -r -p "Cole a External DATABASE_URL do Render (ou aperte ENTER para usar SQLite local): " DATABASE_URL || true
fi

PUBLIC_IP=$(curl -4 -s https://api.ipify.org || curl -4 -s https://ifconfig.me)
DEFAULT_DOMAIN="${PUBLIC_IP//./-}.sslip.io"
echo "IP público detectado: ${PUBLIC_IP}"
if [ -z "${DOMAIN:-}" ]; then
  read -r -p "Domínio HTTPS/WSS [ENTER para usar ${DEFAULT_DOMAIN}]: " DOMAIN || true
fi
DOMAIN="${DOMAIN:-$DEFAULT_DOMAIN}"

echo "-> Domínio HTTPS/WSS selecionado: https://${DOMAIN}"

# 2. Atualiza pacotes e instala dependências básicas
echo ""
echo "[2/7] Instalando dependências (curl, git, build tools)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl git ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https

# 3. Instala Node.js 22 LTS (NodeSource)
echo ""
echo "[3/7] Instalando Node.js 22 LTS..."
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d 'v')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
echo "Node instalado: $(node -v) | NPM: $(npm -v)"

# 4. Instala Caddy (SSL Let's Encrypt automático + WebSocket wss://)
echo ""
echo "[4/7] Instalando Caddy (HTTPS / WSS automático)..."
if ! command -v caddy >/dev/null 2>&1; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg --yes
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -y
  apt-get install -y caddy
fi

# 5. Abre portas 80 e 443 no firewall da VM (Oracle Ubuntu usa iptables REJECT por padrão!)
echo ""
echo "[5/7] Liberando portas 80 e 443 no firewall interno da VM..."
if command -v iptables >/dev/null 2>&1; then
  iptables -C INPUT -p tcp --dport 80 -j ACCEPT 2>/dev/null || iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
  iptables -C INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null || iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
  iptables -C INPUT -p udp --dport 443 -j ACCEPT 2>/dev/null || iptables -I INPUT 6 -m state --state NEW -p udp --dport 443 -j ACCEPT
  if command -v netfilter-persistent >/dev/null 2>&1; then
    netfilter-persistent save || true
  elif [ -d /etc/iptables ]; then
    iptables-save > /etc/iptables/rules.v4 || true
  fi
fi
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp
  ufw allow 443/tcp
  ufw allow 443/udp
fi

# 6. Clona/atualiza o servidor MMO e instala dependências npm
echo ""
echo "[6/7] Baixando e configurando o servidor Ashes of War..."
if [ -d "${APP_DIR}/.git" ]; then
  git -C "${APP_DIR}" pull --ff-only
else
  rm -rf "${APP_DIR}"
  git clone "${REPO_URL}" "${APP_DIR}"
fi

cd "${APP_DIR}"
npm install --omit=dev

cat > "${APP_DIR}/.env" <<EOF
PORT=8080
MAX_PLAYERS=100
DATABASE_URL=${DATABASE_URL}
EOF
chmod 600 "${APP_DIR}/.env"

# Cria serviço systemd (inicia no boot e reinicia automático se cair)
cat > /etc/systemd/system/ashes-of-war.service <<EOF
[Unit]
Description=Ashes of War MMO WebSocket Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
EnvironmentFile=${APP_DIR}/.env
ExecStart=/usr/bin/node ${APP_DIR}/server.js
Restart=always
RestartSec=2
LimitNOFILE=65535
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable ashes-of-war.service
systemctl restart ashes-of-war.service

# 7. Configura Caddy Reverse Proxy (HTTPS + WSS -> localhost:8080)
echo ""
echo "[7/7] Configurando Caddy para https://${DOMAIN} e wss://${DOMAIN}..."
cat > /etc/caddy/Caddyfile <<EOF
${DOMAIN} {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
EOF

systemctl enable caddy
systemctl restart caddy

sleep 4

echo ""
echo "================================================================"
echo "  CONCLUÍDO! Testando servidor local e HTTPS..."
echo "================================================================"
systemctl --no-pager --full status ashes-of-war.service | head -n 12 || true
echo ""
echo "Teste local (http://127.0.0.1:8080/health):"
curl -s http://127.0.0.1:8080/health || echo "Aguardando servidor subir..."
echo ""
echo ""
echo "SUAS URLS DO SERVIDOR EM SÃO PAULO:"
echo "  HTTP API : https://${DOMAIN}"
echo "  WebSocket: wss://${DOMAIN}"
echo ""
echo "IMPORTANTE: Lembre-se de liberar as portas 80 e 443 na"
echo "Security List (VCN -> Subnet -> Ingress Rules) do painel Oracle Cloud!"
echo ""
echo "Depois teste no navegador: https://${DOMAIN}/health"
echo "E mande a URL https://${DOMAIN} pro Gemini atualizar o jogo no itch.io!"
echo "================================================================"
