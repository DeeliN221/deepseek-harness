#!/bin/sh
set -u
umask 077
ln -sf ~/dsh/dmh/app/runtime/node_modules/.bin/dsh /usr/local/bin/dsh

NODE=/usr/local/bin/node
CENTRAL=~/dsh/dmh/harness/plugins/dsh-session-memory/lib/central-node.mjs
LOG=~/dsh/dmh/harness/state/dsh-session-memory-central.log

"$NODE" "$CENTRAL" >> "$LOG" 2>&1 &
node_pid=$!

python3 ~/dsh/dmh/app/service/run.py &
dsh_pid=$!

term() {
  kill -TERM "$node_pid" "$dsh_pid" 2>/dev/null || true
  wait || true
  exit 0
}
trap term TERM INT

while kill -0 "$node_pid" 2>/dev/null && kill -0 "$dsh_pid" 2>/dev/null; do
  sleep 5
done

kill -TERM "$node_pid" "$dsh_pid" 2>/dev/null || true
wait || true
exit 1
