import ipaddress
import socket
from urllib.parse import urlsplit, urlunsplit

BLOCKED_SUFFIXES = ('.localhost', '.local', '.internal')
NAT64 = ipaddress.ip_network('64:ff9b::/96')
SIX_TO_FOUR = ipaddress.ip_network('2002::/16')


class UnsafeUrl(ValueError):
    pass


def _check_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> None:
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif ip in NAT64 or ip in SIX_TO_FOUR:
            raise UnsafeUrl('embedded ipv4 address')
    if not ip.is_global or ip.is_multicast:
        raise UnsafeUrl('non-public address')


def _literal_ip(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    bare = host.split('%', 1)[0]
    try:
        return ipaddress.ip_address(bare)
    except ValueError:
        pass
    # inet_aton also parses decimal, octal, hex and short forms that browsers accept
    try:
        return ipaddress.IPv4Address(socket.inet_aton(host))
    except (OSError, ValueError):
        return None


def assert_public_url(url: str) -> str:
    raw = (url or '').strip()
    try:
        parts = urlsplit(raw)
        host = parts.hostname
        parts.port
    except ValueError as e:
        raise UnsafeUrl('malformed url') from e
    if parts.scheme.lower() not in ('http', 'https'):
        raise UnsafeUrl('scheme not allowed')
    if parts.username is not None or parts.password is not None or '@' in parts.netloc:
        raise UnsafeUrl('credentials in url')
    if not host or any(c.isspace() for c in host):
        raise UnsafeUrl('missing host')
    host = host.rstrip('.').lower()
    if host == 'localhost' or host.endswith(BLOCKED_SUFFIXES):
        raise UnsafeUrl('internal hostname')

    literal = _literal_ip(host)
    if literal is not None:
        _check_ip(literal)
    else:
        try:
            infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
        except (socket.gaierror, UnicodeError, OSError) as e:
            raise UnsafeUrl('host does not resolve') from e
        if not infos:
            raise UnsafeUrl('host does not resolve')
        for info in infos:
            try:
                _check_ip(ipaddress.ip_address(info[4][0].split('%', 1)[0]))
            except ValueError as e:
                raise UnsafeUrl('unparseable address') from e

    return urlunsplit(parts._replace(fragment=''))
