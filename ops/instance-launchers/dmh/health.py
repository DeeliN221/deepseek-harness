import json
import socket
import urllib.request

from netbind import local_bind_address

address = local_bind_address()
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
with opener.open(f'http://{address}:3086/health', timeout=3) as response:
    if not json.load(response)['ready']:
        raise SystemExit(1)
try:
    opener.open(f'http://{address}:{__import__("os").environ.get("DSH_WEB_PORT","3085")}/', timeout=3)
    raise SystemExit('DSH unexpectedly allowed an unauthenticated index request')
except urllib.error.HTTPError as error:
    if error.code != 401:
        raise
