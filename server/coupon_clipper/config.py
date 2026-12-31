"""Runtime settings, read from the environment and from /etc/conf.d/coupon-clipper.

Instance values (team domain, AUD tag, LAN ranges and names, paths) never live in tracked files. The
OpenRC conf.d file is the usual home for them; an environment variable of the same name wins
over the file. ``COUPON_CLIPPER_CONF`` points at a different file (tests use this).
"""

from __future__ import annotations

import os
import shlex
from collections.abc import Mapping
from pathlib import Path

DEFAULT_CONF_FILE = "/etc/conf.d/coupon-clipper"

# Every setting the server reads, with its default. None means "not set".
DEFAULTS: dict[str, str | None] = {
    # SQLite database file.
    "COUPON_CLIPPER_DB": "/var/lib/coupon-clipper/coupon-clipper.db",
    # Comma-separated CIDR ranges whose direct requests are trusted (the LAN). Loopback only
    # by default: the installer writes the real LAN range into conf.d.
    "COUPON_CLIPPER_TRUSTED_NETWORKS": "127.0.0.0/8,::1/128",
    # Comma-separated host names the server answers to on the LAN (the Host header of a trusted
    # request). localhost and IP addresses are always allowed, so unset means "those only".
    "COUPON_CLIPPER_LAN_HOSTS": None,
    # Cloudflare Access team domain, for example "team.cloudflareaccess.com".
    "CF_ACCESS_TEAM_DOMAIN": None,
    # Access application AUD tag. Comma-separated if more than one application fronts the app.
    "CF_ACCESS_AUD": None,
}


def parse_conf_file(text: str) -> dict[str, str]:
    """Parse an OpenRC conf.d file: KEY=value lines, shell quoting, # comments."""
    values: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        key, sep, rest = line.partition("=")
        key = key.strip()
        if not sep or not key.isidentifier():
            continue
        try:
            parts = shlex.split(rest, comments=True)
        except ValueError:
            continue
        values[key] = " ".join(parts)
    return values


def load_settings(environ: Mapping[str, str] | None = None) -> dict[str, str | None]:
    """Settings from defaults, then the conf.d file, then the environment."""
    environ = os.environ if environ is None else environ
    settings = dict(DEFAULTS)
    conf_path = Path(environ.get("COUPON_CLIPPER_CONF", DEFAULT_CONF_FILE))
    try:
        file_values = parse_conf_file(conf_path.read_text("utf-8"))
    except (FileNotFoundError, PermissionError, IsADirectoryError):
        file_values = {}
    for key in DEFAULTS:
        if file_values.get(key):
            settings[key] = file_values[key]
        if environ.get(key):
            settings[key] = environ[key]
    return settings


def app_config(settings: Mapping[str, str | None]) -> dict[str, object]:
    """Map settings to Flask config keys."""
    return {
        "DATABASE": settings["COUPON_CLIPPER_DB"],
        "TRUSTED_NETWORKS": settings["COUPON_CLIPPER_TRUSTED_NETWORKS"],
        "LAN_HOSTS": settings["COUPON_CLIPPER_LAN_HOSTS"],
        "CF_ACCESS_TEAM_DOMAIN": settings["CF_ACCESS_TEAM_DOMAIN"],
        "CF_ACCESS_AUD": settings["CF_ACCESS_AUD"],
    }
