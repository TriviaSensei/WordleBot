#!/bin/bash
# Configuration changes (e.g. editing environment properties) rebuild the nginx
# config without running the app-deploy hooks, so re-apply HTTPS here too.
exec /bin/bash /var/app/current/.platform/hooks/postdeploy/10_https.sh
