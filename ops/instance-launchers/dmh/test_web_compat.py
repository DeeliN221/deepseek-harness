import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
from web_compat import (
    MEMENTO_ARTIFACT, MEMENTO_ORIGINAL_SHA256, MEMENTO_PATCHED_SHA256,
    patch_manifest, patch_memento_client, patch_sentinel,
)

source_path = Path(__file__).with_name('sentinel-original.js')
if not source_path.exists():
    source_path = Path('/home/xbugs/dsh/users/dmh/harness/profiles/web/node_modules/dsh-sentinel/lib/index.js')
source = source_path.read_text()
patched = patch_sentinel(source)
assert patch_sentinel(patched) == patched
start = patched.index('function isLocalAuthority(')
end = patched.index('\n}', patched.index('function requestAllowed(', start)) + 2
js = patched[start:end] + '''
process.env.DSH_SENTINEL_TRUSTED_ORIGIN = 'https://dsh.nas.xbugs.site';
const cases = [
  [{host:'dsh.nas.xbugs.site','sec-fetch-site':'same-origin'}, true],
  [{host:'dsh.nas.xbugs.site','sec-fetch-site':'same-origin',origin:'https://dsh.nas.xbugs.site'}, true],
  [{host:'dsh.nas.xbugs.site','sec-fetch-site':'cross-site',origin:'https://evil.example'}, false],
  [{host:'evil.example','sec-fetch-site':'same-origin'}, false],
  [{host:'dsh.nas.xbugs.site','sec-fetch-site':'same-origin',origin:'https://evil.example'}, false],
  [{host:'dsh.nas.xbugs.site','sec-fetch-site':'same-origin',origin:'http://dsh.nas.xbugs.site'}, false],
  [{host:'dsh.nas.xbugs.site','sec-fetch-site':'same-origin',origin:'null'}, false],
  [{host:'dsh.nas.xbugs.site:444','sec-fetch-site':'same-origin'}, false],
  [{host:'dsh.nas.xbugs.site','sec-fetch-site':'same-site'}, false],
  [{host:'localhost:3085','sec-fetch-site':'same-origin'}, true],
  [{}, true],
];
for (const [headers, expected] of cases) {
  if (requestAllowed({headers}) !== expected) throw new Error(JSON.stringify(headers));
}
delete process.env.DSH_SENTINEL_TRUSTED_ORIGIN;
if (requestAllowed({headers:{host:'dsh.nas.xbugs.site','sec-fetch-site':'same-origin'}})) throw new Error('missing configuration must deny');
console.log('PASS: 12 sentinel access-control cases');
'''
subprocess.run(['node', '--input-type=module', '-e', js], check=True)
html = '<html><link rel="manifest" href="./manifest.webmanifest" /></html>'
result = patch_manifest(html)
assert 'crossorigin="use-credentials"' in result
assert patch_manifest(result) == result
try:
    patch_manifest('<html></html>')
except RuntimeError:
    pass
else:
    raise AssertionError('unexpected template should fail')
print('PASS: manifest credentials, idempotency, upstream shape guard')

# memento client startup overlay: artifact checksum, shape guard, idempotency and
# a full patch from the preserved 0.5.30 original (temp copies only).
artifact = Path(MEMENTO_ARTIFACT)
assert artifact.is_file(), 'memento compat artifact missing: ' + str(artifact)
assert hashlib.sha256(artifact.read_bytes()).hexdigest() == MEMENTO_PATCHED_SHA256, 'artifact checksum'
patched_text = artifact.read_text()
assert 'createLateSettingsScope' in patched_text
with tempfile.TemporaryDirectory() as temp:
    temp = Path(temp)
    target = temp / 'client.js'
    target.write_text('// not the upstream dsh-memento client\n')
    assert patch_memento_client(target, artifact) is False, 'unexpected shape must be skipped'
    assert target.read_text() == '// not the upstream dsh-memento client\n', 'unexpected shape must not be rewritten'
    target.write_text(patched_text)
    assert patch_memento_client(target, artifact) is False, 'already patched must be a no-op'
    real = Path('/home/xbugs/dsh/users/dmh/harness/profiles/web/node_modules/dsh-memento/client/client.js').resolve()
    backup = real.with_name(real.name + '.before-memento-compat')
    original = None
    if backup.is_file():
        original = backup.read_text()
    elif real.is_file() and hashlib.sha256(real.read_bytes()).hexdigest() == MEMENTO_ORIGINAL_SHA256:
        original = real.read_text()
    if original is None:
        print('SKIP: full memento patch case (original 0.5.30 client not retained)')
    else:
        target.write_text(original)
        assert patch_memento_client(target, artifact) is True, 'full patch must apply'
        assert hashlib.sha256(target.read_bytes()).hexdigest() == MEMENTO_PATCHED_SHA256
        assert patch_memento_client(target, artifact) is False, 'second apply must be idempotent'
        assert Path(str(target) + '.before-memento-compat').read_text() == original
        print('PASS: memento client overlay shape guard, idempotency and full patch')
print('PASS: memento artifact checksum')
