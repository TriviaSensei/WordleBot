#!/bin/bash
# Gets/renews a Let's Encrypt certificate and enables HTTPS in nginx.
#
# Runs after every app deploy (hooks/postdeploy) and every configuration change
# (confighooks/postdeploy), because EB rebuilds the nginx config each time.
#
# Optional environment properties:
#   HTTPS_DOMAINS  space-separated domains (default: "www.wordlebot.gg wordlebot.gg")
#   CERTBOT_EMAIL  address for Let's Encrypt expiry notices (default: none)
#
# Only domains whose DNS points at this instance are put on the certificate, so a
# domain that isn't pointed here yet doesn't break the whole request.
# Certificate problems are logged but never fail the deploy - the bot keeps running.
# Log: /var/log/eb-hooks.log

set -uo pipefail

CERT_NAME="wordlebot"
WEBROOT="/var/www/letsencrypt"
CERTBOT="/opt/certbot/bin/certbot"
HTTPS_CONF="/etc/nginx/conf.d/https.conf"

log() { echo "[https] $*"; }

get_env() {
	/opt/elasticbeanstalk/bin/get-config environment -k "$1" 2>/dev/null || true
}

DOMAINS="$(get_env HTTPS_DOMAINS)"
DOMAINS="${DOMAINS:-www.wordlebot.gg wordlebot.gg}"
EMAIL="$(get_env CERTBOT_EMAIL)"
APP_PORT="$(get_env PORT)"
APP_PORT="${APP_PORT:-8080}"

# --- 1. Install certbot once (pip in a venv - certbot isn't packaged for AL2023) ---
if [ ! -x "$CERTBOT" ]; then
	log "Installing certbot..."
	if ! { dnf install -y -q python3 augeas-libs &&
		python3 -m venv /opt/certbot &&
		/opt/certbot/bin/pip install -q --upgrade pip &&
		/opt/certbot/bin/pip install -q certbot; }; then
		log "WARNING: certbot install failed - HTTPS not enabled"
		exit 0
	fi
fi

# --- 2. Work out which domains point at this instance ---
TOKEN="$(curl -s -X PUT http://169.254.169.254/latest/api/token \
	-H 'X-aws-ec2-metadata-token-ttl-seconds: 60')"
MY_IP="$(curl -s -H "X-aws-ec2-metadata-token: $TOKEN" \
	http://169.254.169.254/latest/meta-data/public-ipv4)"

DOMAIN_ARGS=()
for d in $DOMAINS; do
	ip="$(getent ahostsv4 "$d" | awk '{print $1; exit}')"
	if [ -n "$MY_IP" ] && [ "$ip" = "$MY_IP" ]; then
		DOMAIN_ARGS+=(-d "$d")
	else
		log "Skipping $d (resolves to '${ip:-nothing}', this instance is '$MY_IP')"
	fi
done

if [ ${#DOMAIN_ARGS[@]} -eq 0 ]; then
	log "WARNING: no domains point at this instance yet - HTTPS not enabled"
	exit 0
fi

# --- 3. Get the certificate (no-op if a valid one already exists) ---
mkdir -p "$WEBROOT"
if [ -n "$EMAIL" ]; then
	EMAIL_ARGS=(--email "$EMAIL" --no-eff-email)
else
	EMAIL_ARGS=(--register-unsafely-without-email)
fi

if ! "$CERTBOT" certonly --webroot -w "$WEBROOT" \
	--cert-name "$CERT_NAME" "${DOMAIN_ARGS[@]}" \
	--non-interactive --agree-tos "${EMAIL_ARGS[@]}" \
	--keep-until-expiring --expand; then
	log "WARNING: certbot failed - HTTPS not enabled (see /var/log/letsencrypt/letsencrypt.log)"
	exit 0
fi

# --- 4. HTTPS server block, proxying to the app ---
cat > "$HTTPS_CONF" <<EOF
server {
    listen 443 ssl;
    server_name _;

    ssl_certificate     /etc/letsencrypt/live/$CERT_NAME/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$CERT_NAME/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_session_cache   shared:SSL:10m;
    ssl_session_timeout 1d;

    location / {
        proxy_pass          http://127.0.0.1:$APP_PORT;
        proxy_http_version  1.1;
        proxy_set_header    Connection "";
        proxy_set_header    Host \$host;
        proxy_set_header    X-Real-IP \$remote_addr;
        proxy_set_header    X-Forwarded-For \$proxy_add_x_forwarded_for;
        # The app redirects anything without this header to https - without it,
        # every HTTPS request would redirect to itself forever.
        proxy_set_header    X-Forwarded-Proto https;
    }
}
EOF

if nginx -t; then
	systemctl reload nginx
	log "HTTPS enabled for: ${DOMAIN_ARGS[*]}"
else
	log "WARNING: nginx config test failed - removing HTTPS config"
	rm -f "$HTTPS_CONF"
	systemctl reload nginx
	exit 0
fi

# --- 5. Automatic renewal twice a day (systemd timer - AL2023 has no cron) ---
if [ ! -f /etc/systemd/system/certbot-renew.timer ]; then
	cat > /etc/systemd/system/certbot-renew.service <<EOF
[Unit]
Description=Renew Let's Encrypt certificates

[Service]
Type=oneshot
ExecStart=$CERTBOT renew --quiet --deploy-hook "systemctl reload nginx"
EOF
	cat > /etc/systemd/system/certbot-renew.timer <<EOF
[Unit]
Description=Renew Let's Encrypt certificates twice daily

[Timer]
OnCalendar=*-*-* 03,15:00:00
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOF
	systemctl daemon-reload
	systemctl enable --now certbot-renew.timer
	log "Renewal timer installed"
fi

exit 0
