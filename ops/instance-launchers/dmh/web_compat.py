"""Narrow, idempotent NAS compatibility patches for DSH 0.2.2-rc.1.

Apply after profile seeding and before starting Node. Original runtime files are
kept next to each patched file. Reject unexpected upstream shapes.
"""
from pathlib import Path
import hashlib
import re

SENTINEL_OLD = '\treturn isLocalAuthority(authority.replace(/:\\d+$/, ""));'
SENTINEL_NEW = '''\t// NAS trusted-origin compatibility: retain the cross-site/rebinding fence.
\tconst trustedOrigin = process.env.DSH_SENTINEL_TRUSTED_ORIGIN;
\tif (trustedOrigin && site === "same-origin") {
\t\ttry {
\t\t\tconst trusted = new URL(trustedOrigin);
\t\t\tif (trusted.protocol === "https:" && host?.toLowerCase() === trusted.host.toLowerCase()
\t\t\t\t&& (origin === void 0 || origin === trusted.origin)) return true;
\t\t} catch { /* Invalid configuration never expands access. */ }
\t}
''' + SENTINEL_OLD


MEMENTO_CLIENT = '/home/xbugs/dsh/users/dmh/harness/profiles/web/node_modules/dsh-memento/client/client.js'
MEMENTO_ARTIFACT = '/home/xbugs/dsh/users/dmh/harness/memento-compat/client.js.compat1'
MEMENTO_ORIGINAL_SHA256 = 'f087420fde01238734adc2c69fa55135bde819e58ae4cdf7aa7179f01ab1db5a'
MEMENTO_PATCHED_SHA256 = '0737325f775a53713bd8536531944d474d07d5331df80892c9ef3619c829a619'
MEMENTO_MARKER = 'createLateSettingsScope'


def patch_sentinel(text):
    if 'NAS trusted-origin compatibility:' in text:
        return text
    if text.count(SENTINEL_OLD) != 1:
        raise RuntimeError('Unexpected sentinel requestAllowed implementation')
    return text.replace(SENTINEL_OLD, SENTINEL_NEW)


def patch_manifest(text):
    pattern = r'<link\b[^>]*\brel="manifest"[^>]*>'
    matches = list(re.finditer(pattern, text))
    if len(matches) != 1:
        raise RuntimeError('Expected exactly one manifest link')
    tag = matches[0].group()
    if 'crossorigin="use-credentials"' in tag:
        return text
    if 'crossorigin' in tag:
        raise RuntimeError('Unexpected manifest credentials policy')
    return text.replace(tag, tag.replace('<link', '<link crossorigin="use-credentials"', 1), 1)


def patch_memento_client(client_path=None, artifact_path=None):
    """Overlay the dsh-memento late-settings-seam client fix (idempotent, fail-soft).

    The 0.2.2-rc.1 web host applies the dsh-memento client half before the settings
    client plugin provides `configForms`, so the card froze into its read-only
    fallback. The Mac-built artifact carries the late-binding scope; this startup
    step copies it over the resolved profile package. Unexpected upstream client
    shapes are skipped loudly instead of failing container startup.
    """
    client = Path(client_path or MEMENTO_CLIENT).resolve()
    artifact = Path(artifact_path or MEMENTO_ARTIFACT)
    if not client.is_file():
        print('Memento compat skipped: client not found: ' + str(client), flush=True)
        return False
    original = client.read_text()
    if MEMENTO_MARKER in original:
        return False
    digest = hashlib.sha256(original.encode()).hexdigest()
    if digest != MEMENTO_ORIGINAL_SHA256:
        print('Memento compat skipped: unexpected upstream client sha256 ' + digest[:16], flush=True)
        return False
    if not artifact.is_file():
        print('Memento compat skipped: artifact missing: ' + str(artifact), flush=True)
        return False
    patched = artifact.read_text()
    if hashlib.sha256(patched.encode()).hexdigest() != MEMENTO_PATCHED_SHA256:
        print('Memento compat skipped: artifact checksum mismatch', flush=True)
        return False
    backup = client.with_name(client.name + '.before-memento-compat')
    if not backup.exists():
        backup.write_text(original)
    temporary = client.with_name(client.name + '.memento-compat.tmp')
    temporary.write_text(patched)
    temporary.replace(client)
    print('Memento client compatibility applied: ' + str(client), flush=True)
    return True


def apply_web_compat(runtime_cli=None):
    manifests = set()
    for base in ('/home/xbugs/dsh/users/dmh/harness/app/runtime/node_modules/.pnpm', '/home/xbugs/dsh/users/dmh/harness/app/profile-template/node_modules/.pnpm'):
        manifests.update(p.resolve() for p in Path(base).glob(
            '@deepseek-ai+dsh-web-frontend@*/node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html'))
    import glob as _glob
    for _p in _glob.glob('/home/xbugs/dsh/users/dmh/harness/runtime/*/node_modules/.pnpm/@deepseek-ai+dsh-web-frontend@*/node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html'):
        manifests.add(Path(_p).resolve())
    if not manifests:
        raise RuntimeError('DSH frontend manifest template not found')
    # The selected CLI may live outside both image-layer installation roots.
    if runtime_cli is not None:
        for parent in Path(runtime_cli).parents:
            store = parent / '.pnpm'
            if parent.name == 'node_modules' and store.is_dir():
                manifests.update(p.resolve() for p in store.glob(
                    '@deepseek-ai+dsh-web-frontend@*/node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html'))
                break
    sentinel = Path('/home/xbugs/dsh/users/dmh/harness/profiles/web/node_modules/dsh-sentinel/lib/index.js').resolve()
    changes = [(p, patch_manifest(p.read_text())) for p in sorted(manifests)]
    if sentinel.is_file():  # dsh-task-center: Sentinel is optional
        changes.append((sentinel, patch_sentinel(sentinel.read_text())))
    for path, updated in changes:
        original = path.read_text()
        if original == updated:
            continue
        backup = path.with_name(path.name + '.before-nas-web-compat')
        if not backup.exists():
            backup.write_text(original)
        path.write_text(updated)
    try:
        patch_memento_client()
    except Exception as error:  # an optional UI compat layer must never block startup
        print('Memento compat failed: ' + type(error).__name__, flush=True)
    print('NAS web compatibility ready: credentialed manifest, sentinel trusted origin and memento client seam', flush=True)


if __name__ == '__main__':
    apply_web_compat()
