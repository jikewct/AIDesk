#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p webroot certs releases conf
docker compose up -d
# 使用独立的证书目录，避免修改主机上其他服务的续签配置。
certbot/bin/certbot certonly --non-interactive --agree-tos --register-unsafely-without-email \
  --config-dir "$PWD/certs" --logs-dir "$PWD/logs" --work-dir "$PWD/work" \
  --webroot -w "$PWD/webroot" --ip-address 47.122.109.66 --preferred-profile shortlived \
  --keep-until-expiring
cp releases.conf conf/releases.conf
docker compose exec -T nginx nginx -t
docker compose exec -T nginx nginx -s reload
