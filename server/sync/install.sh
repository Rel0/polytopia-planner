#!/bin/sh
# Installs / updates the sync service on the VPS (run from the repo: sh server/sync/install.sh).
# Copies server.py + the systemd unit, adds the rate limit and the /api/sync location to nginx (once), tests and reloads.
set -e
cd "$(dirname "$0")/../.."
. ./deploy.env
SSH="ssh -i $DEPLOY_KEY_DIR/polytopia_vps -o BatchMode=yes -o ConnectTimeout=10 -o UserKnownHostsFile=$DEPLOY_KEY_DIR/known_hosts $DEPLOY_HOST"
tar -C server/sync -czf - server.py polytopia-sync.service nginx-sync.conf | $SSH '
  set -e
  mkdir -p /opt/polytopia-sync && tar -C /opt/polytopia-sync -xzf - 2>/dev/null
  cp /opt/polytopia-sync/polytopia-sync.service /etc/systemd/system/
  cp /opt/polytopia-sync/nginx-sync.conf /etc/nginx/conf.d/polytopia-sync.conf
  SITE=/etc/nginx/sites-available/polytopiaplanner.com
  if ! grep -q "location /api/sync" $SITE; then
    cp $SITE $SITE.bak-sync
    python3 - "$SITE" <<PY
import sys
p = sys.argv[1]; s = open(p).read()
loc = """    # sync between the devices of one player -> local service (encrypted on the device; no client address passed on)
    location /api/sync/ {
        limit_req zone=psync burst=40 nodelay;
        client_max_body_size 7m;
        proxy_pass http://127.0.0.1:8092;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_read_timeout 40s;
        proxy_set_header X-Forwarded-For \"\";
        proxy_set_header X-Real-IP \"\";
    }

    location / { try_files \$uri \$uri/ =404; }"""
s = s.replace("    location / { try_files \$uri \$uri/ =404; }", loc, 1)
open(p, "w").write(s)
PY
  fi
  systemctl daemon-reload
  systemctl enable --now polytopia-sync >/dev/null 2>&1
  systemctl restart polytopia-sync
  nginx -t && systemctl reload nginx
  sleep 1; systemctl is-active polytopia-sync'
