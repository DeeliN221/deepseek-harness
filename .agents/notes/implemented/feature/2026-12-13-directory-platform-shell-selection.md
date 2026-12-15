# Agent Note: Directory-platform shell selection for user terminals

Status: implemented

English | [中文](2026-12-13-directory-platform-shell-selection.zh.md)

## Problem

The right sidebar terminal started the execution environment's default shell, and nothing else. A WSL Host mounts Windows drives, so a Session directory can sit on one — an Obsidian vault on `C:`, for example — where the person's daily tools, aliases and functions live on the Windows side. A WSL shell there cannot run the Windows PowerShell profile, and a Windows shell was not offered at all. Passing the directory through to whichever shell did start also meant the choice could not follow the directory.

The [web sidebar terminal decision](../../archived/feature/2026-09-09-web-sidebar-terminal.md) once had a guide-card shell menu that remembered one path in `dsh.terminal.shell`; [the fix that removed it](../../../../packages/api/terminal-controller/README.md) fixed new terminals to the Host default. One remembered path cannot be right for both a vault on a Windows drive and a checkout under `/home`, and it carried no notion of the platform a shell runs on.

## Decision

`TerminalShell` carries `platform`, the platform of the shell process itself. A Linux execution environment can therefore list both its own shells and Windows shells it reaches through WSL interop, and a consumer that must stay native — sandboxed Agent terminals — can select on it.

Discovery probes every mounted Windows drive it can verify, keeping one entry per executable name as before: Windows PowerShell on any drive, then the PowerShell 7 and later directories, then `cmd.exe`. Drives come from the execution environment's own `/proc/self/mounts`, so a custom mount root, a data drive, or a second Windows installation needs no configuration. The table is read whenever a shell is chosen, so a drive mounted while the Host runs is offered without a restart. Interop shells join the configured or environment default and `shellCandidates` in one list, default first.

The default follows the Session directory. An explicit `shell` profile starts every user terminal, whatever the directory; otherwise a directory on any mounted Windows drive starts the first Windows shell available across the mounted drives — a PowerShell on any drive outranks `cmd.exe` — and every other directory starts the environment's default shell. A request that names a discovered `shellPath` still wins over both.

Startup arguments stay shell-owned: POSIX shells start interactively, PowerShell suppresses only its logo, and `cmd.exe` needs none. A Windows shell therefore loads the profile files a desktop terminal loads.

The guide card keeps one click to the default shell and gains a shell menu reached by an arrow beside it, listing discovered shells grouped by platform with the default marked. The chosen path travels in the tab's navigation parameters and reaches creation as `create.shellPath`; nothing is persisted, so a choice never outlives the terminal it opened and no `dsh.terminal.shell` preference returns.

The Session directory passes to the shell unchanged. The PTY is allocated in the Linux execution environment, so a Windows path would not be a valid child directory; WSL interop translates it instead, and a Windows shell starts in `C:\…` for a drive path and in the `\\wsl.localhost\` share for a WSL-only path.

## Alternatives considered

**Remember one chosen shell globally, as the removed design did.** A single preference cannot serve a vault on a Windows drive and a checkout under `/home`; the directory decides better than any stored path, and a per-terminal parameter keeps the choice where the person made it.

**Discover Windows shells from configuration only.** Every deployment would hardcode its own `/mnt/c/Windows/...` paths, which break on another system drive or a custom mount root, and a failed path would silently offer no Windows shell. The mount table is the environment's own answer.

**Ask PowerShell where it is.** Locating the executable is the problem being solved, so the answer cannot come from running the executable.

**Translate the Session directory to a Windows path before spawning.** The child directory belongs to the Linux PTY allocation, where `C:\…` is not a directory. Interop already produces the Windows form for the Windows process, and the Linux side keeps the directory it validated.

**Start the default Windows shell without a menu.** Selecting among mounted Windows shells would then be impossible, and the card could not show what it will start.

## Consequences

A Windows shell inherits the elevation of the process that started the WSL session; DSH neither elevates nor de-elevates it, so a tool that needs the person's normal token can behave differently from a desktop terminal.

A Windows shell reports no shell activity, so unattended reclamation cannot observe it; it stays until closed or its owner is disposed. A terminal started on a WSL-only directory also keeps the `\\wsl.localhost\` share as its directory, which `cmd.exe` refuses.

## Verification

Unit tests cover drive parsing, Windows shell verification, the directory-based default and ordering, the guide card's caption and menu, and the chosen path reaching creation. The browser end-to-end suite pins the guide card and the default-shell start in replay mode. A real-host probe against this WSL machine resolved `/mnt/c` to drive `C`, discovered Windows PowerShell and `cmd.exe` beside zsh and bash, chose PowerShell for a directory on the drive and zsh elsewhere, and started PowerShell in a PTY.
