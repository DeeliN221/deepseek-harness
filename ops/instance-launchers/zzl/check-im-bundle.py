import html, json, re, sys, urllib.request
base = sys.argv[1] if len(sys.argv) > 1 else 'http://192.168.2.247:3086'
page = open('/tmp/zzl-vj.html', encoding='utf-8', errors='ignore').read()
urls = [html.unescape(u) for u in re.findall(r'(?:href|src)="(plugins/\?\?[^"]*)"', page)]
cookies = {}
for line in open('/tmp/zzl-vj.cj', encoding='utf-8', errors='ignore'):
    if line.startswith('#') or not line.strip():
        continue
    parts = line.split('\t')
    if len(parts) >= 7:
        cookies[parts[5]] = parts[6].strip()
cookie = '; '.join(f'{k}={v}' for k, v in cookies.items())
for u in urls:
    if '@xmanrui/dsh-im' not in u:
        continue
    req = urllib.request.Request(base + '/' + u, headers={'Cookie': cookie})
    data = urllib.request.urlopen(req, timeout=90).read().decode('utf-8', 'ignore')
    print('group-bytes:', len(data))
    print('version-5.11.2:', '5.11.2-zzl.1' in data)
    print('adapter-carriesTitleText:', 'carriesTitleText' in data)
    print('old-5.11.1:', '5.11.1-zzl.1' in data)
    break
else:
    print('dsh-im bundle group not found')
