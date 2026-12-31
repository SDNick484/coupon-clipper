"""LAN versus Cloudflare Access authentication (design section 6.5, Auth).

The rule, applied to every request before it reaches a view:

* A request is **from the tunnel** when it carries a header that Cloudflare's edge sets on
  every proxied request (``Cf-Ray``, ``Cf-Connecting-Ip``) or an Access assertion. cloudflared
  runs in host network mode, so tunnel traffic reaches the app from loopback or the host's own
  LAN address; the source address alone cannot tell it apart.
* A request **not** from the tunnel whose source address is in ``TRUSTED_NETWORKS`` is trusted,
  if its ``Host`` header names this server: ``localhost``, an IP address literal, or a name in
  ``LAN_HOSTS``. Any other Host is refused with a 403. This is the defence against DNS rebinding:
  a hostile page open in a browser on the LAN can point its own hostname at the server's address,
  and the browser then sends requests from a trusted address, but with that hostname as Host. An
  IP literal is never such a name (a browser does no DNS lookup for one), so those need no entry.
* Everything else needs a valid Access JWT in ``Cf-Access-Jwt-Assertion``: RS256, signed by a
  key from the team's ``/cdn-cgi/access/certs``, with our AUD tag and the team as issuer. Both
  email one-time PIN sessions (``email`` claim) and service tokens (``common_name`` claim) pass.

One route is exempt: a GET (or HEAD) of ``/healthz`` answers anyone, because the deployer that
checks which commit is running has no login (``PUBLIC_ENDPOINTS``; see ``health``).

The result is stored as ``g.identity``; ``current_identity()`` returns it.
"""

from __future__ import annotations

import ipaddress
import logging
import re
from dataclasses import dataclass
from typing import Literal, Protocol

import jwt
from flask import Flask, Request, current_app, g, jsonify, request
from werkzeug.wrappers import Response

log = logging.getLogger(__name__)

ASSERTION_HEADER = "Cf-Access-Jwt-Assertion"
# Set by Cloudflare's edge on every request it proxies; a client cannot remove them.
TUNNEL_HEADERS = ("Cf-Ray", "Cf-Connecting-Ip", ASSERTION_HEADER)
# The endpoints answered without a login. Each one tells an anonymous caller something, so adding
# to this set is a security decision: health.healthz gives its status and the commit, no more.
PUBLIC_ENDPOINTS = frozenset({"health.healthz"})
CLOCK_LEEWAY_SECONDS = 30
# The setting behind ``LAN_HOSTS``, named in the refusal and in the log line for the owner.
LAN_HOSTS_SETTING = "COUPON_CLIPPER_LAN_HOSTS"
# Host names always allowed on the LAN branch. IP literals (loopback included) are allowed too.
LOOPBACK_NAMES = frozenset({"localhost"})
# A DNS name as a browser sends it: lowercase labels of letters, digits, "-" and "_".
_LABEL = r"[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?"
_HOST_NAME = re.compile(rf"{_LABEL}(?:\.{_LABEL})*")
_MAX_HOST_NAME = 253
# How many different refused Hosts get a log line. The Host is the caller's text, so cap it.
_MAX_LOGGED_HOSTS = 20

Network = ipaddress.IPv4Network | ipaddress.IPv6Network


class KeySource(Protocol):
    """Finds the public key for a token. ``jwt.PyJWKClient`` is the production one."""

    def get_signing_key_from_jwt(self, token: str) -> jwt.PyJWK: ...


@dataclass(frozen=True)
class Identity:
    kind: Literal["lan", "email", "service_token"]
    # The email address, the service token's common name, or None on the LAN.
    subject: str | None = None


class AuthError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def parse_networks(value: str | list[str] | None) -> list[Network]:
    if not value:
        return []
    items = value.split(",") if isinstance(value, str) else value
    return [ipaddress.ip_network(item.strip(), strict=False) for item in items if item.strip()]


def team_issuer(team_domain: str) -> str:
    domain = team_domain.strip().removeprefix("https://").removeprefix("http://").rstrip("/")
    return f"https://{domain}"


def certs_url(team_domain: str) -> str:
    return f"{team_issuer(team_domain)}/cdn-cgi/access/certs"


def audiences(value: str | list[str] | None) -> list[str]:
    if not value:
        return []
    items = value.split(",") if isinstance(value, str) else value
    return [item.strip() for item in items if item.strip()]


def is_tunnel_request(req: Request) -> bool:
    return any(name in req.headers for name in TUNNEL_HEADERS)


def is_trusted_address(remote_addr: str | None, networks: list[Network]) -> bool:
    if not remote_addr:
        return False
    try:
        address = ipaddress.ip_address(remote_addr)
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return any(address.version == net.version and address in net for net in networks)


def parse_host(value: str | None) -> str | None:
    """The host of a ``Host`` header value: lowercase, port removed. None when missing or malformed.

    ``[::1]:8790`` gives ``::1`` (an IPv6 address must be in brackets, as HTTP requires), and one
    trailing dot is dropped from a name. Anything else that is not a plain name or address (a
    list of hosts, userinfo, a path, a bad port, spaces inside) is malformed.
    """
    if value is None:
        return None
    text = value.strip().lower()
    if text.startswith("["):
        literal, bracket, port = text[1:].partition("]")
        # No zone id ("%eth0"): a browser never sends one, and its text would be free-form.
        if not bracket or "%" in literal or (port and not _is_port(port[1:], port[0])):
            return None
        try:
            return str(ipaddress.IPv6Address(literal))
        except ValueError:
            return None
    host, colon, port = text.partition(":")
    if colon and not _is_port(port, colon):
        return None
    host = host.removesuffix(".")
    if len(host) > _MAX_HOST_NAME or not _HOST_NAME.fullmatch(host):
        return None
    return host


def _is_port(digits: str, separator: str) -> bool:
    return separator == ":" and digits.isascii() and digits.isdigit() and len(digits) <= 5


def is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return False
    return True


def parse_hosts(value: str | list[str] | None) -> frozenset[str]:
    """The ``LAN_HOSTS`` setting as a set of host names. A bad entry is logged and left out."""
    if not value:
        return frozenset()
    items = value.split(",") if isinstance(value, str) else value
    hosts = set()
    for item in items:
        if not item.strip():
            continue
        host = parse_host(item)
        if host is None:
            log.warning("ignoring a %s entry that is not a host name: %r", LAN_HOSTS_SETTING, item)
        else:
            hosts.add(host)
    return frozenset(hosts)


def is_allowed_lan_host(host: str | None, hosts: frozenset[str]) -> bool:
    """May a request with this (parsed) Host be trusted by its address? See the module docstring."""
    if host is None:
        return False
    return host in LOOPBACK_NAMES or host in hosts or is_ip_literal(host)


def _check_lan_host(req: Request, state: dict) -> None:
    """Refuse a LAN request whose Host is not ours. Logs each refused Host once, up to a cap."""
    host = parse_host(req.headers.get("Host"))
    if is_allowed_lan_host(host, state["lan_hosts"]):
        return
    logged = state["refused_hosts"]
    if host not in logged and len(logged) < _MAX_LOGGED_HOSTS:
        logged.add(host)
        if host is None:
            log.warning("refusing LAN request: the Host header is missing or malformed")
        else:
            # A refused host is never an address, so it matched _HOST_NAME: safe to log as is.
            log.warning(
                "refusing LAN request: Host %s is not allowed. If that is this server's name, "
                "add it to %s (a missing setting allows only localhost and IP addresses)",
                host,
                LAN_HOSTS_SETTING,
            )
    raise AuthError(
        403,
        "Host not allowed: use the server's IP address, "
        f"or add this host name to {LAN_HOSTS_SETTING} on the app host",
    )


def verify_access_jwt(
    token: str, *, team_domain: str, audience: list[str], key_source: KeySource
) -> dict:
    """Decode and check an Access JWT. Raises ``jwt.PyJWTError`` if anything is wrong."""
    signing_key = key_source.get_signing_key_from_jwt(token)
    return jwt.decode(
        token,
        signing_key.key,
        algorithms=["RS256"],
        audience=audience,
        issuer=team_issuer(team_domain),
        leeway=CLOCK_LEEWAY_SECONDS,
        options={"require": ["exp", "iat", "aud", "iss"]},
    )


def _default_key_source(team_domain: str) -> KeySource:
    # Caches the key set for an hour and refetches it early when a token names an unknown key
    # id. No per-key cache: that one never expires, so a key Cloudflare retired would live on.
    return jwt.PyJWKClient(certs_url(team_domain), lifespan=3600, timeout=10)


def authenticate(req: Request) -> Identity:
    """Apply the rule in the module docstring. Raises ``AuthError`` to refuse."""
    state = current_app.extensions["coupon_clipper_auth"]
    networks = state["trusted_networks"]
    if not is_tunnel_request(req) and is_trusted_address(req.remote_addr, networks):
        _check_lan_host(req, state)
        return Identity("lan")

    token = req.headers.get(ASSERTION_HEADER)
    if not token:
        raise AuthError(401, "Cloudflare Access identity required")

    team_domain = current_app.config.get("CF_ACCESS_TEAM_DOMAIN")
    aud = audiences(current_app.config.get("CF_ACCESS_AUD"))
    key_source = state["key_source"]
    if not team_domain or not aud or key_source is None:
        log.error("refusing tunnel request: CF_ACCESS_TEAM_DOMAIN or CF_ACCESS_AUD is not set")
        raise AuthError(403, "Access is not configured on this server")

    try:
        claims = verify_access_jwt(
            token, team_domain=team_domain, audience=aud, key_source=key_source
        )
    except jwt.PyJWTError as exc:
        log.warning("refusing Access JWT: %s", exc)
        raise AuthError(403, "invalid Cloudflare Access identity") from exc

    email = claims.get("email")
    if isinstance(email, str) and email:
        return Identity("email", email)
    common_name = claims.get("common_name")
    if isinstance(common_name, str) and common_name:
        return Identity("service_token", common_name)
    raise AuthError(403, "Access identity has neither an email nor a service token")


def current_identity() -> Identity:
    return g.identity


def is_public(req: Request) -> bool:
    """Is this a read of a public endpoint? An unknown path or another method never is."""
    return req.method in ("GET", "HEAD") and req.endpoint in PUBLIC_ENDPOINTS


def _enforce() -> Response | None:
    if is_public(request):
        return None
    try:
        g.identity = authenticate(request)
    except AuthError as exc:
        response = jsonify(error=exc.message)
        response.status_code = exc.status
        return response
    return None


def init_app(app: Flask) -> None:
    """Check every request but ``PUBLIC_ENDPOINTS``, on every blueprint, before its view."""
    team_domain = app.config.get("CF_ACCESS_TEAM_DOMAIN")
    key_source = app.config.get("ACCESS_KEY_SOURCE")
    if key_source is None and team_domain:
        key_source = _default_key_source(team_domain)
    app.extensions["coupon_clipper_auth"] = {
        "trusted_networks": parse_networks(app.config.get("TRUSTED_NETWORKS")),
        "lan_hosts": parse_hosts(app.config.get("LAN_HOSTS")),
        "refused_hosts": set(),
        "key_source": key_source,
    }
    app.before_request(_enforce)
