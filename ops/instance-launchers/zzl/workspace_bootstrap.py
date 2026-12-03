"""Register the persistent NAS workspace through the native DSH API."""
import http.cookiejar
import ipaddress
import json
import urllib.error
import urllib.parse
import urllib.request
import uuid


class WorkspaceBootstrapError(RuntimeError):
    """Safe to log: errors deliberately exclude response bodies and credentials."""


def title_needs_rename(registered, title):
    """Rename only when the caller names a title; an unnamed caller keeps the current one."""
    return title is not None and registered['title'] != title


def ensure_workspace(bind, launch_url, workspace='~/dsh/zzl/workspace', title=None,
                     port=int(__import__("os").environ.get("DSH_WEB_PORT","3085")), timeout=5):
    """Create/reuse one directory registration without changing other workspaces.

    The local host's native cookie is used only in memory. No public network
    request or Authelia exception is needed for this startup operation.
    """
    address = ipaddress.ip_address(bind)
    if not (address.is_private or address.is_loopback):
        raise WorkspaceBootstrapError('Workspace bootstrap requires a private bind address')
    authority = f'[{address}]' if address.version == 6 else str(address)
    origin = f'http://{authority}:{port}'
    launch = urllib.parse.urlsplit(launch_url)
    tokens = urllib.parse.parse_qs(launch.query).get('token', [])
    if launch.scheme not in ('http', 'https') or launch.path != '/' or len(tokens) != 1:
        raise WorkspaceBootstrapError('Invalid local launch URL')
    if not workspace.startswith('/'):
        raise WorkspaceBootstrapError('Workspace path must be absolute')

    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(jar))

    def rpc(method, request):
        body = {
            'type': 'client-request', 'rpcId': str(uuid.uuid4()), 'method': method,
            'payload': {'args': {'request': request}},
        }
        query = urllib.request.Request(
            origin + '/api/' + method, data=json.dumps(body).encode(),
            headers={'Content-Type': 'application/json'})
        with opener.open(query, timeout=timeout) as response:
            result = json.load(response).get('result', {})
        if result.get('ok') is not True:
            raise WorkspaceBootstrapError('DSH rejected ' + method)
        return result.get('value')

    try:
        with opener.open(origin + '/?' + urllib.parse.urlencode({'token': tokens[0]}),
                         timeout=timeout) as response:
            response.read(1)
        value = rpc('workspace/create', {'path': workspace})
        registered = value['workspace']
        if registered['path'] != workspace:
            raise WorkspaceBootstrapError('DSH resolved an unexpected workspace path')
        if title_needs_rename(registered, title):
            registered = rpc('workspace/rename', {
                'workspaceId': registered['workspaceId'], 'title': title,
            })['workspace']
        return {
            'workspaceId': registered['workspaceId'],
            'path': registered['path'], 'title': registered['title'],
            'created': value['created'],
        }
    except WorkspaceBootstrapError:
        raise
    except urllib.error.HTTPError as error:
        raise WorkspaceBootstrapError(f'DSH workspace bootstrap HTTP {error.code}') from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise WorkspaceBootstrapError('DSH workspace bootstrap connection unavailable') from None
    except (KeyError, TypeError, ValueError):
        raise WorkspaceBootstrapError('Invalid DSH workspace bootstrap response') from None
