#!/bin/bash
# Build this checkout and cut one DSH instance over to it.
#
# The machines that serve DSH sit on links where shipping a 1.9 GB release artifact
# costs hours, while a `git fetch` of the same change costs megabytes. This script
# closes that gap: pull the source, build and pack it here, install the runtime for
# this machine's target, rebind the profile by package name and restart the service.
#
# Usage:
#   scripts/machine/update-from-git.sh [ref]
# Environment:
#   DSH_MACHINE_HOME   instance DSH_HOME (default: $HOME/.dsh)
#   DSH_MACHINE_SERVICE systemd user unit (Linux) or launchd label (macOS)
#   DSH_MACHINE_TARGET  install target id (default: detected from host)
#   DSH_MACHINE_NODE    node binary the runtime engine accepts (default: node on PATH)
#   DSH_MACHINE_REPO    checkout to update (default: this repository)
#
# Idempotent: a runtime that already exists for the built commit is reused, so a
# rerun after a failed restart only repeats the cutover.
set -euo pipefail

REF="${1:-master}"
HOME_DIR="${DSH_MACHINE_HOME:-$HOME/.dsh}"
REPO="${DSH_MACHINE_REPO:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)}"
NODE="${DSH_MACHINE_NODE:-$(command -v node)}"
DIST="$HOME_DIR/runtime"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) DEFAULT_TARGET=darwin-arm64 ;;
  Darwin-x86_64) DEFAULT_TARGET=darwin-x64 ;;
  Linux-aarch64 | Linux-arm64) DEFAULT_TARGET=linux-arm64-glibc ;;
  Linux-x86_64) DEFAULT_TARGET=linux-x64-glibc ;;
  *) echo "unsupported host $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
TARGET="${DSH_MACHINE_TARGET:-$DEFAULT_TARGET}"

# The service identity differs per host: a systemd user unit on Linux, a launchd
# agent on macOS. Stop before rebinding so no process holds the previous runtime.
stop_service() {
  case "$(uname -s)" in
    Darwin)
      if [ -n "${DSH_MACHINE_SERVICE:-}" ]; then launchctl bootout "gui/$(id -u)/$DSH_MACHINE_SERVICE" 2>/dev/null || true; sleep 2; fi ;;
    *)
      systemctl --user stop "${DSH_MACHINE_SERVICE:-dsh}"
      sleep 2 ;;
  esac
}

start_service() {
  case "$(uname -s)" in
    Darwin)
      if [ -n "${DSH_MACHINE_SERVICE:-}" ]; then launchctl bootstrap "gui/$(id -u)" "${DSH_MACHINE_PLIST:?DSH_MACHINE_PLIST is required on macOS}"; fi ;;
    *)
      systemctl --user start "${DSH_MACHINE_SERVICE:-dsh}" ;;
  esac
}

report_service() {
  local port="${DSH_MACHINE_PORT:-3080}"
  case "$(uname -s)" in
    Darwin) launchctl list | grep -F "${DSH_MACHINE_SERVICE:-}" || true ;;
    *) systemctl --user is-active "${DSH_MACHINE_SERVICE:-dsh}" || true ;;
  esac
  curl -s -o /dev/null -w 'http=%{http_code}\n' "http://127.0.0.1:$port/" || true
}

echo "[1/9] fetch $REF in $REPO"
cd "$REPO"
git fetch --depth 1 origin "$REF"
git reset --hard FETCH_HEAD
COMMIT=$(git rev-parse --short=10 HEAD)
VERSION=$("$NODE" -p "require('./apps/cli/package.json').version")
NEW_RT="$DIST/dsh-release-$VERSION-$COMMIT"
echo "commit=$COMMIT version=$VERSION target=$TARGET runtime=$NEW_RT"

echo "[2/9] install dependencies"
pnpm install --frozen-lockfile

echo "[3/9] build (client + official)"
DSH_BUILD_CLIENT_PROFILE=official pnpm run build:official --serial

echo "[4/9] pack the self-contained artifact"
pnpm run release:pack:selfcontained

echo "[5/9] install the runtime for this target"
ART="$REPO/dist/dsh-release"
if [ -d "$NEW_RT/node_modules/@deepseek-ai/dsh" ]; then
  echo "runtime already installed for $COMMIT"
else
  "$NODE" "$ART/offline-install.mjs" "$ART" "$NEW_RT" "$TARGET"
fi

echo "[6/9] stop the service and rebind the profile by package name"
stop_service
"$NODE" - "$DIST" "$NEW_RT" "$HOME_DIR" <<'JS'
const fs = require('node:fs')
const path = require('node:path')
const [dist, newRt, home] = process.argv.slice(2)
// Every runtime this instance ever installed is a source of stale links: the
// store directories are content addressed, so a release differs by hash and a
// path substitution cannot work.
const previous = fs.existsSync(dist)
  ? fs.readdirSync(dist).map(name => path.join(dist, name))
    .filter(dir => dir !== newRt && fs.existsSync(path.join(dir, 'node_modules/@deepseek-ai/dsh')))
  : []
const target = name => {
  const dir = path.join(newRt, 'node_modules', name)
  return fs.existsSync(path.join(dir, 'package.json')) ? fs.realpathSync(dir) : null
}
const linksFile = path.join(home, 'plugin-links.json')
if (fs.existsSync(linksFile)) {
  const links = JSON.parse(fs.readFileSync(linksFile, 'utf8'))
  for (const name of Object.keys(links)) if (name.startsWith('@deepseek-ai/')) {
    const next = target(name)
    if (next !== null) links[name] = next
  }
  fs.writeFileSync(linksFile, JSON.stringify(links, null, 2) + '\n')
}
const manifest = path.join(home, 'profiles/web/package.json')
const data = JSON.parse(fs.readFileSync(manifest, 'utf8'))
for (const [name, spec] of Object.entries(data.dependencies)) {
  if (!name.startsWith('@deepseek-ai/')) continue
  const next = target(name)
  if (next !== null) data.dependencies[name] = (String(spec).startsWith('link:') ? 'link:' : 'file:') + next
}
fs.writeFileSync(manifest, JSON.stringify(data, null, 2) + '\n')
let relinked = 0
const walk = dir => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      const link = fs.readlinkSync(file)
      if (!link.includes('/node_modules/')) continue
      if (!previous.some(dir => link.includes(dir))) continue
      const rest = link.split('/node_modules/').pop()
      const name = rest.startsWith('@') ? rest.split('/').slice(0, 2).join('/') : rest.split('/')[0]
      const next = target(name)
      if (next === null) continue
      const temporary = file + '.new'
      try { fs.unlinkSync(temporary) } catch {}
      fs.symlinkSync(next, temporary)
      fs.renameSync(temporary, file)
      relinked += 1
    } else if (entry.isDirectory()) walk(file)
  }
}
for (const base of [path.join(home, 'profiles/web/node_modules'), path.join(home, 'node_modules')]) {
  if (fs.existsSync(base)) walk(base)
}
console.log(`relinked ${relinked}`)
JS

echo "[7/9] point the service at the new runtime"
if [ -n "${DSH_MACHINE_SERVICE:-}" ] && [ "$(uname -s)" = "Darwin" ]; then
  LAUNCHER="${DSH_MACHINE_LAUNCHER:-}"
  if [ -n "$LAUNCHER" ]; then
    [ -f "$LAUNCHER.alpha4-backup" ] || cp -a "$LAUNCHER" "$LAUNCHER.alpha4-backup"
    perl -pi -e "s#$(printf '%s' "$DIST" | sed 's/[#.]/\\&/g')/[A-Za-z0-9._-]+#$NEW_RT#" "$LAUNCHER"
  fi
else
  cat > "$NEW_RT/dsh-launch" <<LAUNCH
#!/bin/sh
exec "$NODE" "$NEW_RT/node_modules/@deepseek-ai/dsh/lib/bin.js" "\$@"
LAUNCH
  chmod 755 "$NEW_RT/dsh-launch"
  DROPIN_DIR="${DSH_MACHINE_DROPIN_DIR:-$HOME/.config/systemd/user/${DSH_MACHINE_SERVICE:-dsh}.service.d}"
  mkdir -p "$DROPIN_DIR"
  cat > "$DROPIN_DIR/99-current-runtime.conf" <<DROPIN
[Unit]
ConditionPathExists=
ConditionPathExists=$NEW_RT/dsh-launch
[Service]
Environment=DSH_BIN=$NEW_RT/dsh-launch
DROPIN
  find "$DROPIN_DIR" -name '99-*.conf' ! -name '99-current-runtime.conf' -delete
  systemctl --user daemon-reload
fi

echo "[8/9] verify the composed profile"
DSH_HOME="$HOME_DIR" "$NODE" "$NEW_RT/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile web --dump-config \
  > "/tmp/dsh-dump-config-$COMMIT.yml" 2> "/tmp/dsh-dump-config-$COMMIT.err"
grep -c "id:" "/tmp/dsh-dump-config-$COMMIT.yml"
test ! -s "/tmp/dsh-dump-config-$COMMIT.err" || cat "/tmp/dsh-dump-config-$COMMIT.err"

echo "[9/9] start and verify"
start_service
sleep 20
report_service
echo "runtime=$NEW_RT commit=$COMMIT"
