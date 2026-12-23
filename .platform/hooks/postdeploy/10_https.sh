#!/bin/bash
# Gets/renews a Let's Encrypt certificate and enables HTTPS in nginx.
#
# Runs:
#   - after every app deploy (hooks/postdeploy)
#   - after every configuration change (confighooks/postdeploy), because EB
#     rebuilds the nginx config each time
#   - twice a day from a systemd timer (renewal + self-repair)
#   - 10 minutes after any failed attempt (up to MAX_RETRIES times)
#
# The retries matter: when EB replaces the instance (e.g. the weekly managed
# platform update), this hook runs BEFORE the Elastic IP is attached, so the
# domains don't point at the instance yet. A later run fixes it.
#
# Optional environment properties:
#   HTTPS_DOMAINS  space-separated domains (default: "www.wordlebot.gg wordlebot.gg")
#   CERTBOT_EMAIL  address for Let's Encrypt expiry notices (default: none)
#
# Only domains whose DNS points at this instance are put on the certificate, so a
# domain that isn't pointed here yet doesn't break the whole request.
# Certificate problems are logged but never fail the deploy - the bot keeps running.
# Logs: /var/log/eb-hooks.log (deploys), journalctl -u wordlebot-https* (timer/retries)

set -uo pipefail

SCRIPT="/var/app/current/.platform/hooks/postdeploy/10_https.sh"
CERT_NAME="wordlebot"
WEBROOT="/var/www/letsencrypt"
CERTBOT="/opt/certbot/bin/certbot"
HTTPS_CONF="/etc/nginx/conf.d/https.conf"
STATE_DIR="/var/lib/wordlebot-https"
RETRY_FILE="$STATE_DIR/retries"
MAX_RETRIES=12 # 10 min apart = 2 hours; after that the twice-daily timer still tries

log() { echo "[https] $*"; }

get_env() {
	/opt/elasticbeanstalk/bin/get-config environment -k "$1" 2>/dev/null || true
}

mkdir -p "$STATE_DIR"

# Never run two copies at once (deploy hook + timer could overlap)
exec 9>/run/wordlebot-https.lock
if ! flock -n 9; then
	log "Another run is in progress - skipping"
	exit 0
fi

# Install the twice-daily timer first, so even a failed run gets retried later.
# It runs this whole script: --keep-until-expiring makes certbot renew only when
# the certificate is within 30 days of expiry, and the rest re-applies nginx config.
install_timer() {
	cat > /etc/systemd/system/wordlebot-https.service <<EOF
[Unit]
Description=Obtain/renew Let's Encrypt certificate and enable HTTPS

[Service]
Type=oneshot
ExecStart=/bin/bash $SCRIPT
EOF
	cat > /etc/systemd/system/wordlebot-https.timer <<EOF
[Unit]
Description=Obtain/renew Let's Encrypt certificate twice daily

[Timer]
OnCalendar=*-*-* 03,15:00:00
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOF
	# remove the renewal-only timer from the first version of this script
	if [ -f /etc/systemd/system/certbot-renew.timer ]; then
		systemctl disable --now certbot-renew.timer >/dev/null 2>&1 || true
		rm -f /etc/systemd/system/certbot-renew.timer /etc/systemd/system/certbot-renew.service
	fi
	systemctl daemon-reload
	systemctl enable --now wordlebot-https.timer >/dev/null 2>&1 || log "WARNING: could not enable timer"
}

# Called when HTTPS couldn't be set up: try again in 10 minutes (limited).
schedule_retry() {
	local n
	n="$(cat "$RETRY_FILE" 2>/dev/null || echo 0)"
	if [ "$n" -ge "$MAX_RETRIES" ]; then
		log "Gave up quick retries after $n attempts - the twice-daily timer will keep trying"
		exit 0
	fi
	echo $((n + 1)) > "$RETRY_FILE"
	if systemd-run --quiet --unit="wordlebot-https-retry-$(date +%s)" \
		--on-active=10min /bin/bash "$SCRIPT"; then
		log "Will retry in 10 minutes (attempt $((n + 1)) of $MAX_RETRIES)"
	fi
	exit 0
}

install_timer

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
		rm -rf /opt/certbot # so the next run starts clean
		schedule_retry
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
	log "WARNING: no domains point at this instance yet (Elastic IP may not be attached yet) - HTTPS not enabled"
	schedule_retry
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
	schedule_retry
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
	rm -f "$RETRY_FILE"
	log "HTTPS enabled for: ${DOMAIN_ARGS[*]}"
else
	log "WARNING: nginx config test failed - removing HTTPS config"
	rm -f "$HTTPS_CONF"
	systemctl reload nginx
	schedule_retry
fi

exit 0
