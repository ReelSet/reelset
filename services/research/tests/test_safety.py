import socket

import pytest

from research.safety import UnsafeUrl, assert_public_url

BLOCKED = [
    'http://127.0.0.1',
    'http://localhost',
    'http://LOCALHOST:8080/x',
    'http://app.localhost',
    'http://printer.local',
    'http://db.internal',
    'http://169.254.169.254/latest',
    'http://10.0.0.5',
    'http://192.168.1.1',
    'http://172.16.0.1',
    'http://100.64.0.1',
    'http://0.0.0.0',
    'http://[::1]',
    'http://[::]',
    'http://[fe80::1]',
    'http://[fc00::1]',
    'http://[::ffff:127.0.0.1]',
    'http://[::ffff:10.0.0.1]',
    'http://[64:ff9b::7f00:1]',
    'http://224.0.0.1',
    'http://2130706433',
    'http://0x7f.1',
    'http://0177.0.0.1',
    'http://127.1',
    'file:///etc/passwd',
    'ftp://x.com',
    'gopher://example.com',
    'javascript:alert(1)',
    'http://user@127.0.0.1',
    'http://user:pw@example.com',
    'https://@example.com',
    'http:///nohost',
    'not a url',
    '',
]


@pytest.fixture
def public_dns(monkeypatch):
    def fake(host, port, *a, **k):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 0))]

    monkeypatch.setattr(socket, 'getaddrinfo', fake)


@pytest.mark.parametrize('url', BLOCKED)
def test_blocked(url, public_dns):
    with pytest.raises(UnsafeUrl):
        assert_public_url(url)


def test_unsafe_url_is_value_error():
    assert issubclass(UnsafeUrl, ValueError)


def test_hostname_resolving_to_private_is_blocked(monkeypatch):
    monkeypatch.setattr(
        socket,
        'getaddrinfo',
        lambda *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('10.1.2.3', 0))],
    )
    with pytest.raises(UnsafeUrl):
        assert_public_url('https://evil.example.com/a')


def test_any_private_answer_blocks(monkeypatch):
    monkeypatch.setattr(
        socket,
        'getaddrinfo',
        lambda *a, **k: [
            (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 0)),
            (socket.AF_INET6, socket.SOCK_STREAM, 6, '', ('::1', 0, 0, 0)),
        ],
    )
    with pytest.raises(UnsafeUrl):
        assert_public_url('https://mixed.example.com')


def test_unresolvable_host_is_blocked(monkeypatch):
    def boom(*a, **k):
        raise socket.gaierror('nope')

    monkeypatch.setattr(socket, 'getaddrinfo', boom)
    with pytest.raises(UnsafeUrl):
        assert_public_url('https://nx.example.com')


def test_public_url_allowed(public_dns):
    assert assert_public_url('https://example.com/a') == 'https://example.com/a'


def test_public_ip_literal_allowed():
    assert assert_public_url('http://93.184.216.34/x') == 'http://93.184.216.34/x'


def test_normalises_whitespace_and_fragment(public_dns):
    assert assert_public_url('  https://example.com/a?b=1#frag ') == 'https://example.com/a?b=1'
