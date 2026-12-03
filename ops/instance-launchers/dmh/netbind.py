"""Choose the container address the DSH web server must bind to.

The container can be attached to more than one Docker network, so
``socket.gethostbyname(socket.gethostname())`` may return an address on a
network the gateway cannot reach. Prefer the local address in the same subnet
as the configured gateway (the network the authenticated reverse proxy joins),
falling back to the first resolved address.
"""
import os
import socket

DEFAULT_GATEWAY = os.environ.get('DSH_GATEWAY_IP', '192.168.32.5').strip()


def local_bind_address():
    override = os.environ.get('DSH_BIND_IP', '').strip()
    if override:
        return override
    hostname = socket.gethostname()
    addresses = []
    try:
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            address = info[4][0]
            if address not in addresses:
                addresses.append(address)
    except OSError:
        addresses = []
    if DEFAULT_GATEWAY.count('.') == 3:
        prefix = DEFAULT_GATEWAY.rsplit('.', 1)[0] + '.'
        for address in addresses:
            if address.startswith(prefix):
                return address
    if addresses:
        return addresses[0]
    return socket.gethostbyname(hostname)
