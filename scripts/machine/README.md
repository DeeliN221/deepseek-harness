# Machine updates

Every instance on a device runs from **source checkouts**, not from a release artifact.
The base and its fork plugins iterate fast, so the cost of an update is the pull plus a
build of whatever moved — never a 1.9 GB artifact transfer, and never a rebind of the
content-addressed store.

## One script

```sh
node scripts/machine/update.mjs [--ref <base-ref>] [--dry-run] [--no-restart] [--relink-only]
```

1. `git fetch --depth 1` every repository in the config; nothing is rebuilt when nothing moved.
2. Build only the repositories whose `HEAD` moved (`pnpm install` when the config says so).
3. Relink each instance profile: `@deepseek-ai/*` dependencies become `link:<base checkout>/packages/...`,
   plugin dependencies become `link:<plugin checkout>`, and `profiles/web/node_modules` gets one
   symlink per package. A profile's previous manifest is kept as `package.json.pre-source-mode`.
4. Compose every profile (`--dump-config`) and refuse to continue when one cannot compose.
5. Restart each instance once and report its HTTP status.

A no-op run costs a handful of shallow fetches (seconds). A base change costs one
`build:official`; a plugin change costs that plugin's build.

## Configuration

`$DSH_UPDATE_CONFIG` or `~/.dsh/update.json`:

```json
{
  "node": "/opt/node24/bin/node",
  "repos": [
    { "base": true, "install": true, "path": "~/dsh/.../deepseek-harness", "branch": "master",
      "build": "build:official --serial" },
    { "path": "~/dsh/.../plugins/dsh-im", "branch": "main", "build": "build",
      "aliases": [{ "name": "@xmanrui/dsh-im", "dir": "." }] },
    { "path": "~/dsh/.../plugins/dsh-session-memory", "branch": "main", "build": "build",
      "aliases": [{ "name": "@deelin221/dsh-session-memory", "dir": "dsh-plugin" }] }
  ],
  "instances": [
    { "home": "~/dsh/zzl/harness", "service": "dsh-zzl", "port": 3085 },
    { "home": "~/.dsh", "service": "site.xbugs.dsh", "port": 3080,
      "launchd": "gui/501/site.xbugs.dsh" }
  ]
}
```

`aliases` bridges the two names a plugin has: the repository's own `package.json` name and
the name the profile depends on (a monorepo member or a renamed package). Without it the
package is simply left as it was.

## What the service still takes from the last release build

The launcher (`svc/run.py` on the home instances, `dsh-main.py` on the Mac) reads the CLI
from `plugin-links.json["@deepseek-ai/dsh"]`, which still points at an installed runtime.
That is the *bootstrap* only: every package the profile loads — including `app-boot`'s
counterparts and the client bundles — comes from the checkouts. Repointing that one entry
at a runtime built from a newer commit is a one-line change when the bootstrap itself moves.

## Back to a release build

The runtime directories from previous releases are untouched. Point
`plugin-links.json["@deepseek-ai/dsh"]` (and the profile, from `package.json.pre-source-mode`)
back at one of them and restart.
