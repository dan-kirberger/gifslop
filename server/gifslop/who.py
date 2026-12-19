"""Who is making a request, without any login.

Everyone reaches gifslop over a Tailscale tailnet (or the LAN), so identity comes from there:

1. `tailscale serve` in front of the app adds Tailscale-User-Login / -Name headers. That's what
   Unraid 7's "Use Tailscale" container option sets up (https://gifslop.<tailnet>.ts.net).
2. Otherwise the caller's tailnet IP (100.64.0.0/10) is looked up with Tailscale's whois:
   the LocalAPI socket if it's mounted (Docker on Unraid:
   /var/run/tailscale/tailscaled.sock), else the `tailscale` CLI.
3. Otherwise (LAN / localhost / no Tailscale) the IP address itself is the identity.

People can pick a nickname, kept in data/users.json against their id.
"""

import email.header
import http.client
import ipaddress
import json
import os
import shutil
import socket
import subprocess
import threading
import time
from collections import OrderedDict

from fastapi import Request

from .config import config

TS_SOCKET = os.environ.get("GIFSLOP_TAILSCALE_SOCKET", "/var/run/tailscale/tailscaled.sock")
_TS_CLI = os.environ.get("GIFSLOP_TAILSCALE_CLI") or shutil.which("tailscale") or (
    r"C:\Program Files\Tailscale\tailscale.exe" if os.path.exists(r"C:\Program Files\Tailscale\tailscale.exe") else None
)
_CGNAT = ipaddress.ip_network("100.64.0.0/10")
_LOOPBACK = {"127.0.0.1", "::1", "localhost"}
# Inside Docker nobody browses from localhost: a header-less loopback request there is Tailscale's
# userspace networking forwarding someone who used the container's plain http tailnet address.
_IN_DOCKER = os.path.exists("/.dockerenv")
USERS_FILE = config.data_dir / "users.json"

_lock = threading.Lock()
_whois_cache: dict[str, tuple[float, dict | None]] = {}
_seen: "OrderedDict[str, dict]" = OrderedDict()  # recent callers, for /api/me?debug


class _UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path: str):
        super().__init__("local-tailscaled.sock", timeout=3)
        self._path = path

    def connect(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(3)
        s.connect(self._path)
        self.sock = s


def _whois_raw(ip: str) -> dict | None:
    if hasattr(socket, "AF_UNIX") and os.path.exists(TS_SOCKET):
        try:
            c = _UnixHTTP(TS_SOCKET)
            c.request("GET", f"/localapi/v0/whois?addr={ip}:1", headers={"Host": "local-tailscaled.sock"})
            r = c.getresponse()
            if r.status == 200:
                return json.loads(r.read())
        except OSError:
            pass
    if _TS_CLI:
        try:
            out = subprocess.run([_TS_CLI, "whois", "--json", ip], capture_output=True, timeout=4,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if out.returncode == 0:
                return json.loads(out.stdout)
        except (OSError, subprocess.SubprocessError, ValueError):
            pass
    return None


def whois(ip: str) -> dict | None:
    """Tailnet user + device for an IP (cached 10 min; misses cached 1 min)."""
    now = time.time()
    hit = _whois_cache.get(ip)
    if hit and now - hit[0] < (600 if hit[1] else 60):
        return hit[1]
    raw = _whois_raw(ip)
    res = None
    if raw:
        up = raw.get("UserProfile") or {}
        node = raw.get("Node") or {}
        host = (node.get("Hostinfo") or {}).get("Hostname") or node.get("ComputedName") or ""
        if up.get("LoginName"):
            res = {"login": up["LoginName"], "name": up.get("DisplayName") or up["LoginName"].split("@")[0],
                   "pic": up.get("ProfilePicURL") or "", "device": host}
    _whois_cache[ip] = (now, res)
    return res


def _client_ip(request: Request) -> str:
    ip = request.client.host if request.client else ""
    # only trust forwarding headers from a proxy on this machine
    if ip in _LOOPBACK:
        fwd = request.headers.get("x-forwarded-for", "").split(",")[0].strip() or request.headers.get("x-real-ip", "")
        if fwd:
            return fwd
    return ip


def _header_text(v: str) -> str:
    """Tailscale serve MIME-encodes non-ASCII names (=?utf-8?q?...?=)."""
    if "=?" not in v:
        return v
    try:
        return str(email.header.make_header(email.header.decode_header(v)))
    except (ValueError, LookupError):
        return v


def _load_users() -> dict:
    try:
        return json.loads(USERS_FILE.read_text("utf-8"))
    except (OSError, ValueError):
        return {}


def identify(request: Request) -> dict:
    """{id, name, via, device, ip}. Stable id per person (tailnet login) or per address."""
    h = request.headers
    ip = _client_ip(request)
    login = h.get("tailscale-user-login")
    if login:
        who = {"id": f"ts:{login}", "name": _header_text(h.get("tailscale-user-name", "")) or login.split("@")[0],
               "via": "tailscale serve", "device": "", "pic": h.get("tailscale-user-profile-pic", "")}
    else:
        info = None
        try:
            if ipaddress.ip_address(ip) in _CGNAT:
                info = whois(ip)
        except ValueError:
            pass
        if info:
            who = {"id": f"ts:{info['login']}", "name": info["name"], "via": "tailscale", "device": info["device"],
                   "pic": info["pic"]}
        elif ip in _LOOPBACK and _IN_DOCKER:
            who = {"id": "tailnet", "name": "someone on the tailnet",
                   "via": "the plain http address, which can't tell people apart (use the https:// one)",
                   "device": "", "pic": ""}
        elif ip in _LOOPBACK:
            who = {"id": "local", "name": "this computer", "via": "localhost", "device": "", "pic": ""}
        else:
            who = {"id": f"ip:{ip}", "name": ip, "via": "network address", "device": "", "pic": ""}
    nick = _load_users().get(who["id"], {}).get("name")
    if nick:
        who["name"] = nick
    who["ip"] = ip
    with _lock:
        _seen[f"{who['id']}|{ip}"] = {**who, "at": time.time(), "client": request.client.host if request.client else "",
                                      "xff": h.get("x-forwarded-for", ""), "ts_header": bool(login)}
        _seen.move_to_end(f"{who['id']}|{ip}")
        while len(_seen) > 50:
            _seen.popitem(last=False)
    return who


def set_name(user_id: str, name: str) -> None:
    with _lock:
        users = _load_users()
        name = name.strip()[:40]
        if name:
            users.setdefault(user_id, {})["name"] = name
        else:
            users.pop(user_id, None)
        tmp = USERS_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(users, indent=1), "utf-8")
        tmp.replace(USERS_FILE)


def recent() -> list[dict]:
    with _lock:
        return list(reversed(_seen.values()))
