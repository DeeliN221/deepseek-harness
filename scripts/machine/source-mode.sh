#!/bin/bash
# Serve one DSH instance from a source checkout instead of a release artifact.
#
# A release artifact is a self-contained closure: installed into a content-addressed
# store, with every profile link rebound to it. That is what makes a release upgrade
# expensive on a slow link. A source checkout needs none of it — the CLI runs from
# `apps/cli/lib/bin.js`, official packages resolve from the workspace's own links, and
# only plugin packages need profile-level symlinks. The update loop then is:
#
#   git pull && pnpm install (only if the lockfile moved) && pnpm build:official && restart
#
# Usage:
#   scripts/machine/source-mode.sh init   [--ref master]
#   scripts/machine/source-mode.sh update [--ref master]
#
# Environment (same names as update-from-git.sh, plus the checkout):
#   DSH_MACHINE_REPO     source checkout (default: this repository's root)
#   DSH_MACHINE_HOME     instance DSH_HOME (default: $HOME/.dsh)
#   DSH_MACHINE_SERVICE  systemd user unit (Linux) or launchd label (macOS)
#   DSH_MACHINE_NODE     node binary the runtime engine accepts (default: node on PATH)
#
# `init` is the one-time switch: it rewrites the profile's official dependencies to
# link into the checkout, rebuilds the profile-level plugin links, and repoints the
# service launcher at the checkout's CLI. `update` is the everyday loop.
set -euo pipefail

MODE="${1:-update}"
REF="master"
[ "${2:-}" = "--ref" ] && REF="${3:-master}"

REPO="${DSH_MACHINE_REPO:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)}"
HOME_DIR="${DSH_MACHINE_HOME:-$HOME/.dsh}"
NODE="${DSH_MACHINE_NODE:-$(command -v node)}"
CLI="$REPO/apps/cli/lib/bin.js"
PROFILE="$HOME_DIR/profiles/web"

stop_service() {
  case "$(uname -s)" in
    Darwin) [ -n "${DSH_MACHINE_SERVICE:-}" ] && launchctl bootout "gui/$(id -u)/$DSH_MACHINE_SERVICE" 2>/dev/null || true; sleep 2 ;;
    *) systemctl --user stop "${DSH_MACHINE_SERVICE:-dsh}"; sleep 2 ;;
  esac
}
start_service() {
  case "$(uname -s)" in
    Darwin) [ -n "${DSH_MACHINE_SERVICE:-}" ] && launchctl bootstrap "gui/$(id -u)" "${DSH_MACHINE_PLIST:?DSH_MACHINE_PLIST is required on macOS}" ;;
    *) systemctl --user start "${DSH_MACHINE_SERVICE:-dsh}" ;;
  esac
}

cd "$REPO"
case "$MODE" in
  update)
    echo "[1/4] pull $REF"
    git fetch --depth 1 origin "$REF"
    git reset --hard FETCH_HEAD
    if ! git diff --quiet HEAD@{1} -- pnpm-lock.yaml 2>/dev/null; then
      echo "[2/4] lockfile moved: pnpm install"
      pnpm install --frozen-lockfile
    else
      echo "[2/4] lockfile unchanged: keep node_modules"
    fi
    echo "[3/4] build"
    DSH_BUILD_CLIENT_PROFILE=official pnpm run build:official --serial
    ;;
  init)
    echo "[1/4] build the checkout"
    pnpm install --frozen-lockfile
    DSH_BUILD_CLIENT_PROFILE=official pnpm run build:official --serial
    ;;
  *) echo "usage: source-mode.sh <init|update> [--ref master]" >&2; exit 2 ;;
esac

echo "[4/4] point the profile and the service at the checkout"
"$NODE" - "$REPO" "$PROFILE" <<'JS'
const fs = require('node:fs')
const path = require('node:path')
const [repo, profile] = process.argv.slice(2)
// Every workspace package, by package name: official dependencies link into source.
const dirs = []
const walk = dir => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(file)
    else if (entry.name === 'package.json') dirs.push(file)
  }
}
walk(path.join(repo, 'packages'))
walk(path.join(repo, 'apps'))
const workspace = new Map()
for (const file of dirs) {
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (typeof manifest.name === 'string' && !workspace.has(manifest.name)) workspace.set(manifest.name, path.dirname(file))
  } catch {}
}
const manifestPath = path.join(profile, 'package.json')
const data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
const modules = path.join(profile, 'node_modules')
const link = (name, target) => {
  const destination = path.join(modules, name)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  try { fs.unlinkSync(destination) } catch {}
  fs.symlinkSync(target, destination, 'dir')
}
let official = 0
const unresolved = []
for (const [name, spec] of Object.entries(data.dependencies)) {
  if (name.startsWith('@deepseek-ai/')) {
    const source = workspace.get(name)
    if (source === undefined) { unresolved.push(name); continue }
    data.dependencies[name] = 'link:' + source
    link(name, source)
    official += 1
    continue
  }
  // Plugin packages stay where their owner keeps them: link and file specs are used
  // as written; a registry version has to be installed, which this script does not do.
  if (/^(link|file):/.test(spec)) link(name, spec.replace(/^(link|file):/, ''))
  else unresolved.push(`${name}@${spec} (registry)`)

}
fs.writeFileSync(manifestPath, JSON.stringify(data, null, 2) + '\n')
console.log(`official linked: ${official}; needs a plugin build: ${unresolved.join(', ') || 'none'}`)
JS

if [ "$(uname -s)" = "Darwin" ]; then
  LAUNCHER="${DSH_MACHINE_LAUNCHER:-}"
  if [ -n "$LAUNCHER" ]; then
    [ -f "$LAUNCHER.artifact-backup" ] || cp -a "$LAUNCHER" "$LAUNCHER.artifact-backup"
    perl -pi -e "s#^RUNTIME = .*#RUNTIME = Path('$REPO')#" "$LAUNCHER"
    perl -pi -e "s#^DSH = .*#DSH = RUNTIME / 'apps/cli/lib/bin.js'#" "$LAUNCHER"
  fi
else
  DROPIN_DIR="${DSH_MACHINE_DROPIN_DIR:-$HOME/.config/systemd/user/${DSH_MACHINE_SERVICE:-dsh}.service.d}"
  mkdir -p "$DROPIN_DIR"
  cat > "$HOME_DIR/source-launch" <<LAUNCH
#!/bin/sh
exec "$NODE" "$CLI" "\$@"
LAUNCH
  chmod 755 "$HOME_DIR/source-launch"
  cat > "$DROPIN_DIR/99-current-runtime.conf" <<DROPIN
[Unit]
ConditionPathExists=
ConditionPathExists=$HOME_DIR/source-launch
[Service]
Environment=DSH_BIN=$HOME_DIR/source-launch
DROPIN
  find "$DROPIN_DIR" -name '99-*.conf' ! -name '99-current-runtime.conf' -delete
  systemctl --user daemon-reload
fi

echo "[verify] composed profile"
stop_service
DSH_HOME="$HOME_DIR" "$NODE" "$CLI" --profile web --dump-config > "/tmp/source-mode-dump.yml" 2> "/tmp/source-mode-dump.err" || true
grep -c "id:" "/tmp/source-mode-dump.yml"
test ! -s "/tmp/source-mode-dump.err" || { echo "compose warnings:"; cat "/tmp/source-mode-dump.err"; }
start_service
sleep 15
case "$(uname -s)" in
  Darwin) launchctl list | grep -F "${DSH_MACHINE_SERVICE:-}" || true ;;
  *) systemctl --user is-active "${DSH_MACHINE_SERVICE:-dsh}" || true ;;
esac
curl -s -o /dev/null -w 'http=%{http_code}\n' "http://127.0.0.1:${DSH_MACHINE_PORT:-3080}/" || true
