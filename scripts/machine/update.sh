#!/bin/bash
# One update loop for every DSH instance on this device.
#
# The base and its fork plugins iterate fast, so the cost of an update has to be the
# pull itself plus a build of whatever moved — not a release artifact transfer, not a
# store rebind of thousands of links. This script keeps that shape:
#
#   fetch every configured repository -> build only the ones whose HEAD moved ->
#   relink the instance profiles (cheap, by package name) -> verify -> restart once.
#
# Nothing is rebuilt when nothing moved; a no-op run costs a handful of shallow fetches.
#
# Usage:
#   scripts/machine/update.sh [--ref <base-ref>] [--dry-run] [--no-restart]
#
# Configuration (default ~/.dsh/update.json, override with DSH_UPDATE_CONFIG):
#   {
#     "node": "/path/to/node",                 // optional, engine-compatible binary
#     "repos": [
#       { "path": "/repo/harness", "branch": "master", "build": "build:official --serial", "install": true },
#       { "path": "/repo/plugins/dsh-im", "branch": "main", "build": "build" }
#     ],
#     "instances": [
#       { "home": "/home/u/dsh/zzl/harness", "service": "dsh-zzl", "port": 3085 },
#       { "home": "/home/u/.dsh", "service": "site.xbugs.dsh", "port": 3080,
#         "launchd": "gui/501/site.xbugs.dsh", "plist": "/Users/u/Library/LaunchAgents/site.xbugs.dsh.plist",
#         "launcher": "/Users/u/.local/bin/dsh-main.py" }
#     ]
#   }
#
# The base repository is the one whose build product the instances run
# (`apps/cli/lib/bin.js`); plugin repositories only need to be built and linked.
set -euo pipefail

REF=""
DRY=0
RESTART=1
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) REF="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --no-restart) RESTART=0; shift ;;
    *) echo "usage: update.sh [--ref <ref>] [--dry-run] [--no-restart]" >&2; exit 2 ;;
  esac
done

CONFIG="${DSH_UPDATE_CONFIG:-$HOME/.dsh/update.json}"
[ -f "$CONFIG" ] || { echo "missing config: $CONFIG" >&2; exit 1; }
NODE="${DSH_UPDATE_NODE:-$(node -e "try{process.stdout.write(require('$CONFIG').node||'')}catch{}" 2>/dev/null || true)}"
NODE="${NODE:-$(command -v node)}"
STATE="${DSH_UPDATE_STATE:-$HOME/.dsh/update-state.json}"
run() { if [ "$DRY" = 1 ]; then echo "  would: $*"; else "$@"; fi }

mapfile -t REPOS < <("$NODE" -e "
const c=require('$CONFIG');
for(const r of c.repos)console.log([r.path,r.branch||'main',r.build||'',r.install?'1':'0',r.base?'1':'0'].join('\t'))
")
[ "${#REPOS[@]}" -gt 0 ] || { echo "config lists no repositories" >&2; exit 1; }

echo "[1/5] fetch ${#REPOS[@]} repositories"
CHANGED=()
for row in "${REPOS[@]}"; do
  IFS=$'\t' read -r path branch build install base <<<"$row"
  [ -d "$path/.git" ] || { echo "  skip (not a git checkout): $path" >&2; continue; }
  target="origin/$branch"
  [ -n "$REF" ] && [ "$base" = "1" ] && target="$REF"
  run git -C "$path" fetch --depth 1 origin "$target" 2>/dev/null || run git -C "$path" fetch origin "$branch"
  local_before=$(git -C "$path" rev-parse HEAD)
  remote_after=$(git -C "$path" rev-parse FETCH_HEAD 2>/dev/null || git -C "$path" rev-parse "$target")
  if [ "$local_before" = "$remote_after" ]; then
    echo "  = $(basename "$path") already at ${local_before:0:10}"
    continue
  fi
  echo "  > $(basename "$path") ${local_before:0:10} -> ${remote_after:0:10}"
  if [ "$DRY" = 0 ]; then git -C "$path" reset --hard "$remote_after" >/dev/null; fi
  CHANGED+=("$row")
done

if [ "${#CHANGED[@]}" -eq 0 ]; then
  echo "[2/5] nothing moved — no rebuild, no restart"
  exit 0
fi

echo "[2/5] build changed repositories"
for row in "${CHANGED[@]}"; do
  IFS=$'\t' read -r path branch build install base <<<"$row"
  echo "  building $(basename "$path")"
  if [ "$install" = "1" ]; then
    run bash -c "cd '$path' && pnpm install --frozen-lockfile"
  fi
  if [ -n "$build" ]; then
    run bash -c "cd '$path' && DSH_BUILD_CLIENT_PROFILE=official pnpm run $build"
  elif [ "$install" = "1" ]; then
    # A base checkout without a build script still needs its client bundles.
    run bash -c "cd '$path' && DSH_BUILD_CLIENT_PROFILE=official pnpm run build"
  fi
done

echo "[3/5] relink instance profiles"
if [ "$DRY" = 0 ]; then
  "$NODE" - "$CONFIG" <<'JS'
const fs = require('node:fs')
const path = require('node:path')
const config = require(process.argv[2])
// Source of truth for every package name this device can serve: the base checkout's
// workspace plus every configured plugin checkout.
const byName = new Map()
const collect = repo => {
  const manifest = path.join(repo, 'package.json')
  if (!fs.existsSync(manifest)) return
  try {
    const data = JSON.parse(fs.readFileSync(manifest, 'utf8'))
    if (typeof data.name === 'string') byName.set(data.name, repo)
  } catch {}
}
const walk = dir => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(file)
    else if (entry.name === 'package.json') collect(path.dirname(file))
  }
}
for (const repo of config.repos) {
  if (repo.base) { walk(path.join(repo.path, 'packages')); walk(path.join(repo.path, 'apps')) }
  collect(repo.path)
}
for (const instance of config.instances) {
  const profile = path.join(instance.home, 'profiles/web')
  const manifestPath = path.join(profile, 'package.json')
  const modules = path.join(profile, 'node_modules')
  const data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  let official = 0, plugin = 0
  const relink = (name, target) => {
    const destination = path.join(modules, name)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    try { fs.unlinkSync(destination) } catch {}
    fs.symlinkSync(target, destination, 'dir')
  }
  for (const [name, spec] of Object.entries(data.dependencies)) {
    const source = byName.get(name)
    if (name.startsWith('@deepseek-ai/')) {
      if (source === undefined) continue
      data.dependencies[name] = 'link:' + source
      relink(name, source)
      official += 1
      continue
    }
    if (source !== undefined) {
      data.dependencies[name] = 'link:' + source
      relink(name, source)
      plugin += 1
    } else if (/^(link|file):/.test(spec)) {
      // Keep a repository-less plugin (third-party drop) where its owner put it.
      const target = spec.replace(/^(link|file):/, '')
      if (fs.existsSync(target)) relink(name, target)
    }
  }
  fs.writeFileSync(manifestPath, JSON.stringify(data, null, 2) + '\n')
  console.log(`  ${instance.home}: official ${official}, plugins ${plugin}`)
}
JS
fi

echo "[4/5] verify composed profiles"
if [ "$DRY" = 0 ]; then
  BASE_PATH=$("$NODE" -e "const c=require('$CONFIG');process.stdout.write((c.repos.find(r=>r.base)||{}).path||'')")
  CLI="$BASE_PATH/apps/cli/lib/bin.js"
  for home in $("$NODE" -e "const c=require('$CONFIG');for(const i of c.instances)console.log(i.home)"); do
    out="/tmp/dsh-verify-$(echo "$home" | tr '/' '_').yml"
    if DSH_HOME="$home" "$NODE" "$CLI" --profile web --dump-config > "$out" 2> "$out.err"; then
      echo "  $(basename "$home"): $(grep -c 'id:' "$out") entries"
      if [ -s "$out.err" ]; then echo "  WARN $(basename "$home") compose stderr:"; sed 's/^/    /' "$out.err" | head -5; fi
    else
      echo "  FAIL $(basename "$home") could not compose; keeping it on the previous build" >&2
      sed 's/^/    /' "$out.err" | head -5 >&2
      exit 1
    fi
  done
fi

if [ "$RESTART" = 0 ]; then echo "[5/5] restart skipped"; exit 0; fi
echo "[5/5] restart instances"
for row in $("$NODE" -e "
const c=require('$CONFIG');
for(const i of c.instances)console.log([i.home,i.service||'dsh',i.port||3080,i.launchd||'',i.plist||'',i.launcher||''].join('\t'))
"); do
  IFS=$'\t' read -r home service port launchd plist launcher <<<"$row"
  if [ -n "$launchd" ]; then
    [ -n "$launcher" ] && [ -f "$launcher" ] && run perl -pi -e "s#^DSH = .*#DSH = Path(\"$("$NODE" -e "const c=require('$CONFIG');process.stdout.write((c.repos.find(r=>r.base)||{}).path)")\") / \"apps/cli/lib/bin.js\"#" "$launcher"
    run launchctl kickstart -k "$launchd"
  else
    run systemctl --user restart "$service"
  fi
  sleep 12
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/" || true)
  echo "  $service: http=$code"
done
if [ "$DRY" = 0 ]; then
  "$NODE" -e "
const fs=require('fs');const state=process.argv[1];
const config=require(process.argv[2]);
const built={};for(const repo of config.repos){try{built[repo.path]=require('child_process').execSync('git -C '+repo.path+' rev-parse HEAD',{encoding:'utf8'}).trim()}catch{}}
fs.writeFileSync(state,JSON.stringify({at:new Date().toISOString(),commits:built},null,2)+'\n')
" "$STATE" "$CONFIG"
fi
