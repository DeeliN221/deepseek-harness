#!/usr/bin/env python3
"""Run an isolated DSH and a narrowly gated SSO bootstrap handoff."""
import http.server
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import threading
import time
import urllib.parse
from netbind import local_bind_address
from seed_profile import seed_profile
from workspace_bootstrap import WorkspaceBootstrapError, ensure_workspace

PROFILE = 'web'


def data_root(environ):
    """Return the instance DSH_HOME; the unit always passes it as an environment value."""
    return Path(environ.get('DSH_HOME', '~/dsh/zzl/harness')).expanduser()


def workspace_root(environ, data):
    """Return the workspace next to DSH_HOME unless the unit names one explicitly.

    home keeps both under one data root (~/dsh/zzl); the NAS is only a read-only data
    mount, not a runtime host, and the dmh instance mounts /data-dmh, so the sibling layout holds for
    every instance while DSH_WORKSPACE stays available as an override.
    """
    return Path(environ.get('DSH_WORKSPACE') or data.parent / 'workspace')


DATA = data_root(os.environ)
WORKSPACE = workspace_root(os.environ, DATA)
WORKSPACE_TITLE = os.environ.get('DSH_WORKSPACE_TITLE') or None
ATTACHMENT_OVERLAY = Path(__file__).with_name('attachment-local.patch.yml')
PUBLIC_URL = os.environ.get('DSH_PUBLIC_URL', 'https://dsh.nas.xbugs.site/')
BIND = local_bind_address()
WEB_PORT = int(os.environ.get('DSH_WEB_PORT', '3085'))
ENTRY_PORT = int(os.environ.get('DSH_ENTRY_PORT', '3086'))
BOOTSTRAP = DATA / 'bootstrap-url.txt'
GATEWAY = os.environ.get('DSH_GATEWAY_IP', '192.168.2.5')
stopping = threading.Event()
workspace_ready = threading.Event()
process = None


def ready():
    return (process is not None and process.poll() is None
            and BOOTSTRAP.exists() and workspace_ready.is_set())


def extra_trusted_hosts(value=None):
    """Return the extra authorities the browser-trust fence must accept."""
    text = os.environ.get('DSH_EXTRA_TRUSTED_HOSTS', '') if value is None else value
    return [item.strip() for item in text.split(',') if item.strip()]


def attachment_overlay(profile_patch, overlay=None):
    """Return the maintained overlay that retires a deployed attachment-local copy.

    The 2026-11-22 deployment overlay copy of `@deepseek-ai/dsh-attachment-local`
    lives outside the package graph and cannot resolve the `sharp` dependency
    that image uploads need. An instance whose profile still mounts that copy
    gets the stock package through this overlay; profiles without it stay
    untouched, so their startup log carries no missing-entry warning.
    """
    path = ATTACHMENT_OVERLAY if overlay is None else Path(overlay)
    if not path.is_file():
        return None
    try:
        text = Path(profile_patch).read_text()
    except OSError:
        return None
    return path if 'attachment-local-compat' in text else None


def build_web_command(cli, bind, port, public_url, patch=None, extra_hosts=()):
    """Build the `dsh web` argv, keeping the profile name first so the CLI expands it.

    `dsh <profile> ...` becomes `dsh --profile <profile> ...` only while the
    first argument is the bare profile name, so optional flags follow it.
    """
    command = ['node', cli, PROFILE]
    if patch is not None:
        command += ['--patch', str(patch)]
    command += ['--no-open', '--host', bind, '--port', str(port),
                '--public-url', public_url,
                '--trusted-host', urllib.parse.urlsplit(public_url).netloc]
    for host in extra_hosts:
        command += ['--trusted-host', host]
    return command


def initialize_workspace():
    attempts = 0
    while not stopping.is_set():
        if BOOTSTRAP.exists():
            try:
                result = ensure_workspace(BIND, BOOTSTRAP.read_text().strip(),
                                          workspace=str(WORKSPACE), title=WORKSPACE_TITLE)
                status = DATA / 'workspace-ready.json'
                status.write_text(json.dumps(result, ensure_ascii=False) + '\n')
                status.chmod(0o600)
                workspace_ready.set()
                print('DSH workspace ready: ' + result['path'], flush=True)
                return
            except (WorkspaceBootstrapError, OSError) as error:
                if attempts % 15 == 0:
                    detail = str(error) if isinstance(error, WorkspaceBootstrapError) else type(error).__name__
                    print('DSH workspace initialization pending: ' + detail, flush=True)
                attempts += 1
        if stopping.wait(2):
            return


class Entry(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path == '/health':
            alive = ready()
            self.send_response(200 if alive else 503)
            self.end_headers()
            self.wfile.write(json.dumps({'ready': alive}).encode())
            return
        # This listener is not published. Only the authenticated Caddy route
        # may exchange the current launch token on behalf of the owner.
        if (self.path != '/entry' or self.client_address[0] != GATEWAY
                or self.headers.get('Remote-User') not in ('zzl', 'xbugs')):
            self.send_error(403)
            return
        if not ready():
            self.send_error(503, 'DSH is starting')
            return
        target = urllib.parse.urlsplit(BOOTSTRAP.read_text().strip())
        expected = urllib.parse.urlsplit(PUBLIC_URL)
        if (target.scheme, target.netloc, target.path) != (expected.scheme, expected.netloc, expected.path):
            self.send_error(503)
            return
        self.send_response(303)
        self.send_header('Location', target.geturl())
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.end_headers()


def shutdown(*_):
    stopping.set()
    if process is not None and process.poll() is None:
        process.terminate()


PLUGIN_LINKS = DATA / 'plugin-links.json'


def ensure_plugin_links():
    """Link /data-hosted plugins into the image-layer profile node_modules.

    The web profile's node_modules is a symlink into the image layer, so a
    rebuilt image silently drops plugin links that live on the data volume.
    Restoring them at start-up keeps the profile's bundle list resolvable.
    """
    # 2026-12-01: native instance no longer has the /app image layer; the old
    # restore step was already a no-op. Keep an explicit no-op instead of a
    # dangling path reference.
    return
    try:
        links = json.loads(PLUGIN_LINKS.read_text())
    except (OSError, ValueError):
        return
    modules = Path('~/dsh/zzl/workspace/projects/dsh-profile-template/node_modules')
    if not modules.is_dir():
        return
    for name, target in links.items():
        target_path = Path(str(target))
        if not target_path.is_dir():
            print('DSH plugin link skipped: ' + name, flush=True)
            continue
        link = modules / name
        try:
            link.parent.mkdir(parents=True, exist_ok=True)
            if link.is_symlink() and link.resolve() == target_path.resolve():
                continue
            if link.exists() or link.is_symlink():
                link.unlink()
            link.symlink_to(target_path, target_is_directory=True)
            print('DSH plugin linked: ' + name, flush=True)
        except OSError as error:
            print('DSH plugin link failed: ' + name + ' ' + type(error).__name__, flush=True)


SSH_MULTIPLEXING = DATA / 'ssh-controlmaster.conf'


def ensure_ssh_multiplexing():
    """Restore the ssh ControlMaster drop-in after a container rebuild.

    Device probes are `ssh <host> echo ok` with a 2500 ms budget, and a cold
    handshake over Tailscale costs 1.0-2.7 s per device. /etc lives in the
    image layer and /root/.ssh is a read-only mount, so the drop-in that makes
    those probes reuse one connection is lost whenever the container is
    recreated; re-seeding it from ~/dsh/zzl keeps the task board's device panel
    honest.
    """
    source = SSH_MULTIPLEXING
    target = Path('/etc/ssh/ssh_config.d/60-controlmaster.conf')
    try:
        text = source.read_text()
    except OSError:
        return
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists() and target.read_text() == text:
            return
        target.write_text(text)
        target.chmod(0o644)
        print('DSH ssh multiplexing restored: ' + str(target), flush=True)
    except OSError as error:
        print('DSH ssh multiplexing failed: ' + type(error).__name__, flush=True)


HINDSIGHT_HOME = DATA / 'hindsight'


def ensure_hindsight_home():
    """Restore ~/.hindsight after a container rebuild.

    The hindsight plugin reads its config from $HOME/.hindsight/coding-agent.json.
    $HOME lives in the image layer, so the symlink into ~/dsh/zzl disappears whenever
    the container is recreated; without it the plugin falls back to the cloud
    endpoint, finds no bank and silently injects nothing.
    """
    if os.environ.get('HINDSIGHT_CONFIG'):
        return
    source = HINDSIGHT_HOME
    target = Path.home() / '.hindsight'
    try:
        source.mkdir(parents=True, exist_ok=True)
        if target.is_symlink() and target.resolve() == source.resolve():
            return
        if target.exists() or target.is_symlink():
            target.unlink()
        target.symlink_to(source, target_is_directory=True)
        print('DSH hindsight home linked: ' + str(target), flush=True)
    except OSError as error:
        print('DSH hindsight home failed: ' + type(error).__name__, flush=True)


def select_runtime_cli():
    """Use the existing persistent plugin link; absent link retains the image CLI."""
    if not PLUGIN_LINKS.exists():
        return str(Path('~/dsh/zzl/harness/runtime/dsh-release-0.2.22/node_modules/@deepseek-ai/dsh/lib/bin.js').expanduser())
    def unique_pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise RuntimeError('Duplicate plugin-links key')
            result[key] = value
        return result
    links = json.loads(PLUGIN_LINKS.read_text(), object_pairs_hook=unique_pairs)
    if not isinstance(links, dict):
        raise RuntimeError('plugin-links must be an object')
    if '@deepseek-ai/dsh' not in links:
        return str(Path('~/dsh/zzl/harness/runtime/dsh-release-0.2.22/node_modules/@deepseek-ai/dsh/lib/bin.js').expanduser())
    target = links['@deepseek-ai/dsh']
    if not isinstance(target, str):
        raise RuntimeError('Invalid selected DSH package path')
    package = Path(target)
    if not package.is_absolute() or '..' in package.parts:
        raise RuntimeError('Selected DSH package must be absolute')
    actual = package.resolve(strict=True)
    vendor = (DATA / 'runtime').resolve(strict=True)
    # Shared core tree: dmh and zzl load the same bytes, differing only in DSH_HOME.
    shared = Path('/home/xbugs/dsh/core').resolve(strict=True)
    if vendor not in actual.parents and shared not in actual.parents:
        raise RuntimeError('Selected DSH package is outside persistent vendor and the shared core tree')
    metadata = json.loads((actual / 'package.json').read_text())
    cli = package / 'lib/bin.js'
    if metadata.get('name') != '@deepseek-ai/dsh' or not cli.is_file():
        raise RuntimeError('Selected DSH package has no valid CLI')
    if actual not in cli.resolve(strict=True).parents:
        raise RuntimeError('Selected CLI escapes its package')
    return str(cli)


def main():
    global process
    os.umask(0o077)
    DATA.mkdir(parents=True, exist_ok=True)
    workspace = WORKSPACE
    workspace.mkdir(parents=True, exist_ok=True)
    instructions = workspace / 'AGENTS.md'
    if not instructions.exists():
        with instructions.open('x') as output:
            output.write(Path(__file__).with_name('workspace-AGENTS.md').read_text())
        instructions.chmod(0o660)
    (DATA / 'workspace-ready.json').unlink(missing_ok=True)
    seed_profile()
    ensure_plugin_links()
    ensure_ssh_multiplexing()
    ensure_hindsight_home()
    from web_compat import apply_web_compat
    selected_cli = select_runtime_cli()
    apply_web_compat(runtime_cli=selected_cli)
    credentials = DATA / '.credentials.yaml'
    if credentials.exists():
        credentials.chmod(0o600)
    BOOTSTRAP.unlink(missing_ok=True)
    env = os.environ.copy()
    env['DSH_CLIENT_DEFERRED'] = (env.get('DSH_CLIENT_DEFERRED', '') + ' -dsh-plantuml').strip()
    public = urllib.parse.urlsplit(PUBLIC_URL)
    env['DSH_SENTINEL_TRUSTED_ORIGIN'] = public.scheme + '://' + public.netloc
    key = Path('/run/secrets/magpie-key').read_text().strip()
    if not key:
        raise SystemExit('Magpie credential is empty')
    env['MAGPIE_LINE_00000001_API_KEY'] = key
    if not ATTACHMENT_OVERLAY.is_file():
        print('DSH attachment overlay missing: ' + ATTACHMENT_OVERLAY.name, flush=True)
    patch = attachment_overlay(DATA / 'profiles' / PROFILE / 'cordis.patch.yml')
    command = build_web_command(selected_cli, BIND, WEB_PORT, PUBLIC_URL,
                                patch=patch, extra_hosts=extra_trusted_hosts())
    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    process = subprocess.Popen(command, env=env, cwd=str(WORKSPACE),
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
    server = http.server.ThreadingHTTPServer((BIND, ENTRY_PORT), Entry)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    threading.Thread(target=initialize_workspace, daemon=True).start()
    print('DSH automatic backup disabled', flush=True)
    for line in process.stdout:
        clean = re.sub(r'\x1b\[[0-9;]*m', '', line)
        match = re.search(r'https?://[^\s]+[?&]token=[^\s]+', clean)
        if match:
            value = match.group(0)
            if value.startswith(PUBLIC_URL + '?token='):
                temporary = BOOTSTRAP.with_suffix('.tmp')
                temporary.write_text(value + '\n')
                temporary.chmod(0o600)
                temporary.replace(BOOTSTRAP)
        clean = re.sub(r'([?&]token=)[^\s&]+', r'\1[redacted]', clean)
        print(clean, end='', flush=True)
    code = process.wait()
    stopping.set()
    server.shutdown()
    BOOTSTRAP.unlink(missing_ok=True)
    raise SystemExit(code)


if __name__ == '__main__':
    main()
