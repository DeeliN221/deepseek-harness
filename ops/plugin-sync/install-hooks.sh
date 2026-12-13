#!/bin/bash
# Install the post-commit propagation hook into every maintained plugin checkout.
#
# The hook runs ops/plugin-sync/sync.mjs for the committed plugin only, in the
# background under one lock, so a commit never blocks on ssh or a restart.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
harness=$(cd "$here/../.." && pwd)
plugins=$(cd "$harness/../plugins" && pwd)

installed=0
for dir in "$plugins"/*/; do
  repo=${dir%/}
  [ -d "$repo/.git" ] || continue
  name=$(basename "$repo")
  hook="$repo/.git/hooks/post-commit"
  if [ -f "$hook" ] && ! grep -q 'dsh-plugin-sync' "$hook" 2>/dev/null; then
    cp "$hook" "$hook.bak-$(date +%Y%m%dT%H%M%S)"
    echo "backed up existing hook in $name"
  fi
  cat > "$hook" <<EOF
#!/bin/bash
# dsh-plugin-sync: propagate this commit to every DSH instance that loads the plugin.
name=\$(basename "\$(git rev-parse --show-toplevel)")
mkdir -p /tmp/dsh-plugin-sync
(
  flock /tmp/dsh-plugin-sync/hook.lock node "$harness/ops/plugin-sync/sync.mjs" --only "\$name" \\
    > "/tmp/dsh-plugin-sync/hook-\$name.log" 2>&1
) &
exit 0
EOF
  chmod +x "$hook"
  installed=$((installed + 1))
  echo "hook installed: $name"
done
echo "total: $installed"
