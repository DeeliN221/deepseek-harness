# Machine updates from git

The machines that serve DSH do not share a fast link with the host that cuts releases:
measuring one of them showed 66 KB/s toward the release host and 5.7 MB/s toward GitHub,
so shipping a 1.9 GB artifact over the first link costs hours while the same change as
source costs megabytes. `update-from-git.sh` exists for that shape of deployment: pull,
build and pack here, install the runtime for this machine's target, rebind the profile,
restart the service.

## Usage

```sh
# Linux, systemd user unit named dsh
DSH_MACHINE_HOME=$HOME/.dsh \
DSH_MACHINE_SERVICE=dsh \
DSH_MACHINE_NODE=/opt/node24/bin/node \
scripts/machine/update-from-git.sh master

# macOS, launchd agent
DSH_MACHINE_HOME=$HOME/.dsh \
DSH_MACHINE_SERVICE=site.xbugs.dsh \
DSH_MACHINE_PLIST=$HOME/Library/LaunchAgents/site.xbugs.dsh.plist \
DSH_MACHINE_LAUNCHER=$HOME/.local/bin/dsh-main.py \
scripts/machine/update-from-git.sh master
```

`DSH_MACHINE_TARGET` overrides the detected install target (`darwin-arm64`,
`linux-x64-glibc`, …). `DSH_MACHINE_NODE` must satisfy the engine range the release
declares; a machine whose default `node` is too new should point at the binary it
already trusts.

## What it leaves behind

- One runtime per built commit under `$DSH_HOME/runtime/dsh-release-<version>-<commit>`;
  the previous runtimes stay, so rolling back is pointing the service back at one of them.
- `profiles/web/package.json`, `plugin-links.json` and every `@deepseek-ai/*` symlink are
  rebound **by package name**: the runtime store is content addressed, so the directories
  differ between releases and a path substitution cannot work.
- A systemd drop-in (`99-current-runtime.conf`) or the launcher rewrite is the only thing
  that decides which runtime the service starts.
- The composed profile is dumped before the service starts; a non-empty stderr means the
  update stopped with the service still on the previous runtime.

## Automatic runs

A timer keeps a machine on the branch without a manual step:

```ini
# ~/.config/systemd/user/dsh-update.service
[Service]
Type=oneshot
ExecStart=%h/dsh/scripts/machine/update-from-git.sh master
Environment=DSH_MACHINE_HOME=%h/.dsh
Environment=DSH_MACHINE_SERVICE=dsh
```

```ini
# ~/.config/systemd/user/dsh-update.timer
[Timer]
OnCalendar=*-*-* 04:30:00
Persistent=true

[Install]
WantedBy=timers.target
```

macOS uses the same command from a `launchd` calendar interval, or from a `post-merge`
git hook when the checkout is updated by hand:

```sh
# .git/hooks/post-merge
#!/bin/sh
exec "$(git rev-parse --show-toplevel)/scripts/machine/update-from-git.sh" master
```
