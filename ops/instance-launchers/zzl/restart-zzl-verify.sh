#!/bin/bash
set -u
LOG=/tmp/dsh-im-zzl-restart.log
echo "== restart requested $(date -Is) ==" >> "$LOG"
systemctl --user restart dsh-zzl.service >> "$LOG" 2>&1
for i in $(seq 1 90); do
  curl -sf -o /dev/null http://127.0.0.1:3085/ && break
  sleep 2
done
echo "active: $(systemctl --user is-active dsh-zzl.service) at $(date -Is)" >> "$LOG"
bash /home/xbugs/dsh/users/zzl/svc/verify-im-logos.sh
