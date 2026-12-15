#!/usr/bin/env python3
"""
QNX-OptiSort XR — Multi-Origin HTTP (:8080) & HTTPS (:8443) Telemetry Bridge

Connects the browser / Meta Quest 3S WebXR Factory & Pixel-Only CV Pipeline to:
  1. Live QNX OS 8.0 Real-Time Controller running in QEMU (TCP 127.0.0.1:9100)
  2. Optional host dev build of the same C controller (TCP 127.0.0.1:9101), used
     only to develop the UI while QEMU is not running. It is never compared with
     QNX and the UI shows no timing statistics for it.

Features:
  - Auto-generates local TLS certificate (certs/cert.pem) with LAN IP SAN so
    Meta Quest 3S Browser unlocks WebXR (immersive-vr / immersive-ar) & Camera.
  - Auto-starts the host dev build build/sorter_non_rtos (:9101) if not running.
  - Auto-connects and hot-reconnects to QNX 8.0 (:9100) as soon as QEMU boots.
  - Streams real-time FIRE_NOZZLE & STATUS events over SSE (/api/events).
  - Forwards camera frames (POST /api/frame, raw RGBA) to the on-target QNX vision
    ("FRAME" command + binary payload), so any browser camera feeds the QNX classifier.
  - Runs scripts/trace_qnx8.sh on request (kernel trace -> Perfetto JSON under /traces/).

Security model (this bridge can start sorting commands and a kernel trace on the target):
  - No CORS headers. POSTs carrying an Origin header must come from the same host:port as the
    Host header, so other websites open in the same browser cannot drive the controller.
  - The Host header must be localhost, 127.0.0.1, [::1], this machine's LAN IP, or a name in
    OPTISORT_ALLOWED_HOSTS (comma separated). This stops DNS rebinding.
  - HTTP binds to 127.0.0.1 (OPTISORT_HTTP_BIND), HTTPS to 0.0.0.0 (OPTISORT_HTTPS_BIND) because
    the Meta Quest reaches it over the LAN.
  - OPTISORT_TOKEN: if set, every connection to a controller starts with
    {"cmd":"AUTH","token":"..."} and the token is handed to the spawned host build through its
    environment. The token is never logged and never sent to browsers.
"""

import http.server
import ipaddress
import json
import math
import os
import queue
import re
import signal
import socket
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT_DIR / "web"
DOCS_DIR = ROOT_DIR / "docs"
CERTS_DIR = Path(os.environ.get("OPTISORT_CERTS_DIR", str(ROOT_DIR / "certs")))
NON_RTOS_BIN = ROOT_DIR / "build" / "sorter_non_rtos"
TRACES_DIR = ROOT_DIR / "build" / "traces"
TRACE_SCRIPT = ROOT_DIR / "scripts" / "trace_qnx8.sh"
MAX_FRAME_BYTES = 640 * 480 * 4
MAX_CMD_BYTES = 64 * 1024
CERT_DAYS = 30
CERT_RENEW_BEFORE_S = 2 * 24 * 3600

HTTP_PORT = int(os.environ.get("OPTISORT_HTTP_PORT", "8080"))
HTTPS_PORT = int(os.environ.get("OPTISORT_HTTPS_PORT", "8443"))
QNX_HOST = os.environ.get("OPTISORT_QNX_HOST", "127.0.0.1")  # a Raspberry Pi on the LAN works too
QNX_PORT = int(os.environ.get("OPTISORT_QNX_PORT", "9100"))
NON_RTOS_PORT = int(os.environ.get("OPTISORT_POSIX_PORT", "9101"))
HTTP_BIND = os.environ.get("OPTISORT_HTTP_BIND", "127.0.0.1")
HTTPS_BIND = os.environ.get("OPTISORT_HTTPS_BIND", "0.0.0.0")  # the headset connects over the LAN
OPENSSL = os.environ.get("OPTISORT_OPENSSL", "openssl")
TOKEN = os.environ.get("OPTISORT_TOKEN", "")  # shared secret for the controller link; never log it
EXTRA_HOSTS = [h.strip().lower() for h in os.environ.get("OPTISORT_ALLOWED_HOSTS", "").split(",") if h.strip()]


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        if ip and not ip.startswith("127."):
            return ip
    except Exception:
        pass
    try:
        out = subprocess.check_output(["ifconfig"], text=True)
        for line in out.splitlines():
            line = line.strip()
            if line.startswith("inet ") and "127.0.0.1" not in line:
                parts = line.split()
                if len(parts) >= 2:
                    return parts[1]
    except Exception:
        pass
    return "127.0.0.1"


def _san_entries(lan_ip: str, extra_hosts):
    """(kind, value) pairs for the certificate: localhost, loopback, the LAN IP and extra hosts."""
    entries = [("DNS", "localhost"), ("IP", "127.0.0.1"), ("IP", "::1")]
    for h in [lan_ip] + list(extra_hosts):
        try:
            entries.append(("IP", str(ipaddress.ip_address(h))))
        except ValueError:
            if re.fullmatch(r"[A-Za-z0-9.-]+", h or ""):
                entries.append(("DNS", h))
    seen, out = set(), []
    for e in entries:
        if e not in seen:
            seen.add(e)
            out.append(e)
    return out


def _cert_is_good(cert_file: Path, entries) -> bool:
    """True if the certificate is valid for at least 2 more days and lists every wanted IP / DNS name."""
    try:
        chk = subprocess.run([OPENSSL, "x509", "-in", str(cert_file), "-noout", "-checkend", str(CERT_RENEW_BEFORE_S)],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if chk.returncode != 0:
            return False
        txt = subprocess.run([OPENSSL, "x509", "-in", str(cert_file), "-noout", "-text"],
                             capture_output=True, text=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError):
        return False
    have_ip, have_dns = set(), set()
    for m in re.finditer(r"IP Address:([0-9A-Fa-f:.]+)", txt):
        try:
            have_ip.add(str(ipaddress.ip_address(m.group(1).rstrip(","))))
        except ValueError:
            pass
    for m in re.finditer(r"DNS:([A-Za-z0-9.*-]+)", txt):
        have_dns.add(m.group(1).lower())
    for kind, val in entries:
        if (kind, val) in (("DNS", "localhost"), ("IP", "127.0.0.1"), ("IP", "::1")):
            continue  # baseline names; an older certificate without ::1 is still fine
        if kind == "IP" and val not in have_ip:
            return False
        if kind == "DNS" and val.lower() not in have_dns:
            return False
    return True


def ensure_tls_cert(lan_ip: str, certs_dir: Path = None, extra_hosts=()):
    """Self-signed certificate for localhost + the LAN IP, valid 30 days.

    Regenerated when it expires within 2 days or does not list the current LAN IP (or an
    OPTISORT_ALLOWED_HOSTS name). The private key is created with mode 0600.
    """
    certs_dir = Path(certs_dir or CERTS_DIR)
    certs_dir.mkdir(parents=True, exist_ok=True)
    cert_file = certs_dir / "cert.pem"
    key_file = certs_dir / "key.pem"
    entries = _san_entries(lan_ip, extra_hosts)
    if cert_file.exists() and key_file.exists() and _cert_is_good(cert_file, entries):
        try:
            os.chmod(key_file, 0o600)
        except OSError:
            pass
        return str(cert_file), str(key_file)

    # A config file instead of -addext: the LibreSSL that macOS ships as /usr/bin/openssl and
    # OpenSSL 1.1 / 3 all accept it.
    alt, counts = [], {"DNS": 0, "IP": 0}
    for kind, val in entries:
        counts[kind] += 1
        alt.append(f"{kind}.{counts[kind]} = {val}")
    conf = ("[req]\ndistinguished_name = dn\nx509_extensions = v3\nprompt = no\n"
            "[dn]\nCN = QNX-OptiSort-XR\n"
            "[v3]\nsubjectAltName = @alt\nbasicConstraints = CA:FALSE\n"
            "[alt]\n" + "\n".join(alt) + "\n")
    old_umask = os.umask(0o077)
    try:
        with tempfile.TemporaryDirectory(dir=str(certs_dir), prefix=".gen-") as tmp:
            tmpd = Path(tmp)
            (tmpd / "openssl.cnf").write_text(conf)
            tkey = tmpd / "key.pem"
            fd = os.open(str(tkey), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            os.close(fd)
            subprocess.run(
                [OPENSSL, "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                 "-keyout", str(tkey), "-out", str(tmpd / "cert.pem"),
                 "-days", str(CERT_DAYS), "-config", str(tmpd / "openssl.cnf")],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            os.chmod(tkey, 0o600)
            os.replace(str(tkey), str(key_file))
            os.replace(str(tmpd / "cert.pem"), str(cert_file))
    finally:
        os.umask(old_umask)
    os.chmod(key_file, 0o600)
    print(f"[bridge] new TLS certificate in {certs_dir} for {', '.join(v for _, v in entries)}")
    return str(cert_file), str(key_file)


# ----------------------------------------------------------------------------------------------
# Request checks: Host allow-list (DNS rebinding) and same-origin for POSTs.
# ----------------------------------------------------------------------------------------------
def split_host_port(value: str):
    """'localhost:8080' -> ('localhost', '8080'); '[::1]:8443' -> ('::1', '8443'); bad -> (None, None)."""
    v = (value or "").strip().lower()
    if not v or any(c in v for c in " \t/\\@?#"):
        return None, None
    if v.startswith("["):
        end = v.find("]")
        if end < 0:
            return None, None
        host, rest = v[1:end], v[end + 1:]
        if rest and not (rest.startswith(":") and rest[1:].isdigit()):
            return None, None
        return host, rest[1:] or ""
    if v.count(":") > 1:
        return None, None
    host, _, port = v.partition(":")
    if port and not port.isdigit():
        return None, None
    return host or None, port


class HostPolicy:
    def __init__(self, extra):
        self._extra = set(extra)
        self._lock = threading.Lock()
        self._lan_ip = get_lan_ip()
        self._checked = time.monotonic()

    def lan_ip(self):
        return self._lan_ip

    def allows(self, hostname) -> bool:
        if not hostname:
            return False
        if hostname in ("localhost", "127.0.0.1", "::1") or hostname in self._extra or hostname == self._lan_ip:
            return True
        # The LAN IP can change (Wi-Fi roaming): re-read it, at most every 30 s, but only for IP literals.
        try:
            ipaddress.ip_address(hostname)
        except ValueError:
            return False
        with self._lock:
            if time.monotonic() - self._checked < 30:
                return False
            self._checked = time.monotonic()
            self._lan_ip = get_lan_ip()
        return hostname == self._lan_ip


def origin_matches_host(origin: str, host_header: str) -> bool:
    """True if the Origin header names the same host:port the request was sent to."""
    try:
        o = urllib.parse.urlsplit(origin)
    except ValueError:
        return False
    if o.scheme not in ("http", "https") or not o.netloc:
        return False  # includes the literal "null" origin
    return o.netloc.lower() == (host_header or "").strip().lower()


class BadRequest(Exception):
    pass


def _num(req: dict, key: str, default, lo, hi, integer=True):
    """A finite number from the JSON body, clamped to [lo, hi]; BadRequest if it is not a number."""
    v = req.get(key, default)
    if isinstance(v, bool) or v is None:
        raise BadRequest(f"{key}: not a number")
    if isinstance(v, str):
        try:
            v = float(v.strip())
        except ValueError:
            raise BadRequest(f"{key}: not a number")
    if not isinstance(v, (int, float)):
        raise BadRequest(f"{key}: not a number")
    try:
        f = float(v)
    except OverflowError:
        raise BadRequest(f"{key}: out of range")
    if not math.isfinite(f):
        raise BadRequest(f"{key}: not finite")
    f = max(lo, min(hi, f))
    return int(f) if integer else f


def _reject_constant(name):
    raise ValueError("NaN / Infinity are not valid JSON")


class EventBroadcaster:
    def __init__(self):
        self._lock = threading.Lock()
        self._clients = []

    def subscribe(self) -> queue.Queue:
        q = queue.Queue(maxsize=256)
        with self._lock:
            self._clients.append(q)
        return q

    def unsubscribe(self, q: queue.Queue):
        with self._lock:
            if q in self._clients:
                self._clients.remove(q)

    def publish(self, payload: dict):
        msg = json.dumps(payload)
        with self._lock:
            dead = []
            for q in self._clients:
                try:
                    q.put_nowait(msg)
                except queue.Full:
                    try:
                        q.get_nowait()
                        q.put_nowait(msg)
                    except Exception:
                        dead.append(q)
            for d in dead:
                if d in self._clients:
                    self._clients.remove(d)


BROADCASTER = EventBroadcaster()


class TargetLink:
    """Persistent TCP JSON-line link to a C actuator daemon (:9100 QNX 8.0 or :9101 host dev build)."""

    def __init__(self, name: str, host: str, port: int, on_connect=None):
        self.name = name
        self.host = host
        self.port = port
        self.on_connect = on_connect
        self.sock = None
        self.connected = False
        self.auth_rejected = False
        self._auth_msg_printed = False
        self.last_status = {
            "connected": False,
            "target": name,
            "os": f"{name} (awaiting connection on :{port})",
            "stress_threads": 0,
            "avg_jitter_us": 0.0,
            "max_jitter_us": 0.0,
            "total_fired": 0,
        }
        self._lock = threading.Lock()
        self._thread = threading.Thread(target=self._reader_loop, daemon=True)
        self._thread.start()

    def send_cmd(self, obj: dict, payload: bytes = b"") -> bool:
        line = (json.dumps(obj) + "\n").encode("utf-8") + payload
        with self._lock:
            if not self.sock:
                return False
            try:
                self.sock.sendall(line)
                return True
            except Exception:
                try:
                    self.sock.close()
                except Exception:
                    pass
                self.sock = None
                self.connected = False
                return False

    def _reader_loop(self):
        while True:
            try:
                s = socket.create_connection((self.host, self.port), timeout=2.0)
                s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                s.settimeout(None)
                self.auth_rejected = False
                with self._lock:
                    self.sock = s
                    self.connected = not TOKEN  # with a token, "connected" means "authenticated"
                if TOKEN:
                    # First line of every connection, before anything else. Never logged.
                    self.send_cmd({"cmd": "AUTH", "token": TOKEN})
                self.send_cmd({"cmd": "PING"})

                def link_up():
                    with self._lock:
                        if self.sock is not s:
                            return
                        self.connected = True
                    if self.on_connect:
                        self.on_connect(self)
                    BROADCASTER.publish({
                        "event": "LINK_STATE",
                        "target": self.name,
                        "connected": True,
                        "port": self.port,
                    })

                if not TOKEN:
                    link_up()

                buf = b""
                while True:
                    chunk = s.recv(4096)
                    if not chunk:
                        break
                    buf += chunk
                    while b"\n" in buf:
                        raw_line, buf = buf.split(b"\n", 1)
                        line = raw_line.decode("utf-8", errors="replace").strip()
                        if not line:
                            continue
                        try:
                            msg = json.loads(line)
                            if msg.get("event") == "AUTH":
                                # Answer to our AUTH line: handled here, never shown to browsers.
                                if msg.get("ok") is True:
                                    self._auth_msg_printed = False
                                    link_up()
                                else:
                                    self.auth_rejected = True
                                    if not self._auth_msg_printed:
                                        self._auth_msg_printed = True
                                        print(f"[bridge] {self.name} {self.host}:{self.port} rejected OPTISORT_TOKEN: "
                                              "start the controller with the same token (--token or OPTISORT_TOKEN). "
                                              "Retrying every 10 s.", file=sys.stderr, flush=True)
                                    raise ConnectionError("auth rejected")
                                continue
                            msg["target"] = self.name
                            msg["live_binary"] = True
                            if msg.get("event") == "STATUS":
                                msg["connected"] = True
                                self.last_status = msg
                            BROADCASTER.publish(msg)
                        except ConnectionError:
                            raise
                        except Exception:
                            pass
            except Exception:
                pass

            was_conn = self.connected
            with self._lock:
                if self.sock:
                    try:
                        self.sock.close()
                    except Exception:
                        pass
                    self.sock = None
                self.connected = False
                self.last_status["connected"] = False

            if was_conn:
                BROADCASTER.publish({
                    "event": "LINK_STATE",
                    "target": self.name,
                    "connected": False,
                    "port": self.port,
                })
            time.sleep(10.0 if self.auth_rejected else 1.2)


class ControllerBridgeState:
    def __init__(self):
        self.active_mode = "HOST_DEV"  # "QNX8" when the QEMU target is live
        self.stress_threads = 4
        self.belt_speed_mm_s = 2400
        self.vision_mode = "BROWSER"  # or "QNX": frames go to the on-target classifier
        self.frames_forwarded = 0
        self.trace = {"state": "idle"}
        self._trace_lock = threading.Lock()
        self.qnx_link = TargetLink("QNX8", QNX_HOST, QNX_PORT, on_connect=self._replay)
        self.posix_link = TargetLink("HOST_DEV", "127.0.0.1", NON_RTOS_PORT, on_connect=self._replay)

    def _replay(self, link):
        # A (re)started controller gets the dashboard's current settings back.
        link.send_cmd({"cmd": "SET_STRESS", "threads": self.stress_threads})
        link.send_cmd({"cmd": "SET_BELT", "speed_mm_s": self.belt_speed_mm_s})

    def live_link(self):
        if self.qnx_link.connected:
            return self.qnx_link
        if self.posix_link.connected:
            return self.posix_link
        return None

    def set_belt(self, speed_mm_s: int):
        self.belt_speed_mm_s = max(50, min(10000, int(speed_mm_s)))
        cmd = {"cmd": "SET_BELT", "speed_mm_s": self.belt_speed_mm_s}
        self.qnx_link.send_cmd(cmd)
        self.posix_link.send_cmd(cmd)

    def forward_frame(self, hdr: dict, payload: bytes):
        link = self.live_link()
        if not link:
            return {"forwarded": False}
        w, h = int(hdr.get("w", 160)), int(hdr.get("h", 100))
        if not (0 < w <= 640 and 0 < h <= 480):
            raise ValueError("frame size out of range")
        cmd = {
            "cmd": "FRAME",
            "w": w,
            "h": h,
            "fmt": str(hdr.get("fmt", "RGBA"))[:6],
            "len": len(payload),
            "seq": int(hdr.get("seq", 0)),
            "ts_ns": int(hdr.get("ts_ns", 0)) if link is self.qnx_link else 0,
            "live": 1 if hdr.get("live") else 0,
            "gate": 0 if hdr.get("gate") in (0, "0", False) else 1,
        }
        ok = link.send_cmd(cmd, payload)
        if ok:
            self.frames_forwarded += 1
        return {"forwarded": ok, "target": link.name}

    def start_trace(self, seconds: float):
        with self._trace_lock:
            if self.trace.get("state") == "running":
                return False
            self.trace = {"state": "running", "seconds": seconds, "started": time.time()}
        BROADCASTER.publish({"event": "TRACE_STATUS", **self.trace})
        threading.Thread(target=self._run_trace, args=(seconds,), daemon=True).start()
        return True

    def _run_trace(self, seconds: float):
        try:
            proc = subprocess.run(
                ["bash", str(TRACE_SCRIPT), str(seconds)],
                cwd=str(ROOT_DIR), capture_output=True, text=True, timeout=300,
            )
            summary_file = TRACES_DIR / "latest.summary.json"
            if proc.returncode != 0 or not summary_file.exists():
                tail = (proc.stdout + proc.stderr).strip().splitlines()[-6:]
                result = {"state": "error", "log": tail}
            else:
                summary = json.loads(summary_file.read_text())
                name = Path(summary.get("trace", "latest.txt")).with_suffix(".json").name
                result = {"state": "done", "summary": summary, "url": f"/traces/{name}"}
        except Exception as exc:  # noqa: BLE001 - reported to the dashboard
            result = {"state": "error", "log": [str(exc)]}
        with self._trace_lock:
            self.trace = result
        BROADCASTER.publish({"event": "TRACE_STATUS", **result})

    def sync_stress(self, threads: int):
        self.stress_threads = max(0, min(16, int(threads)))
        self.qnx_link.send_cmd({"cmd": "SET_STRESS", "threads": self.stress_threads})
        self.posix_link.send_cmd({"cmd": "SET_STRESS", "threads": self.stress_threads})

    def reset_stats(self):
        self.qnx_link.send_cmd({"cmd": "RESET_STATS"})
        self.posix_link.send_cmd({"cmd": "RESET_STATS"})

    def schedule_sort(self, item_id: int, material: str, nozzle: int, delay_us: int):
        cmd = {
            "cmd": "SCHEDULE_SORT",
            "item_id": int(item_id),
            "material": str(material),
            "nozzle": int(nozzle),
            "delay_us": int(delay_us),
        }
        # The QNX 8.0 target always wins. The host dev build only keeps the conveyor
        # moving while QEMU is down; it is labelled as such and never timed in the UI.
        if self.qnx_link.connected and self.qnx_link.send_cmd(cmd):
            self.active_mode = "QNX8"
            return {"dispatched_to": "QNX8_LIVE_QEMU", "live": True}
        if self.posix_link.connected and self.posix_link.send_cmd(cmd):
            self.active_mode = "HOST_DEV"
            return {"dispatched_to": "HOST_DEV_BUILD", "live": True}
        return {"dispatched_to": "DISCONNECTED", "live": False}

    def snapshot(self) -> dict:
        return {
            "active_mode": self.active_mode,
            "stress_threads": self.stress_threads,
            "qnx8_connected": self.qnx_link.connected,
            "qnx8_status": self.qnx_link.last_status,
            "posix_connected": self.posix_link.connected,
            "posix_status": self.posix_link.last_status,
            "belt_speed_mm_s": self.belt_speed_mm_s,
            "vision_mode": self.vision_mode,
            "frames_forwarded": self.frames_forwarded,
            "trace": self.trace,
        }


STATE = None
HOSTS = None  # HostPolicy, created in main()


class BridgeHTTPHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def log_message(self, fmt, *args):
        # Keep console clean during high-frequency sorting telemetry
        if self.path.startswith(("/api/cmd", "/api/events", "/api/frame", "/api/status")):
            return
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def end_headers(self):
        # No Access-Control-Allow-* headers: the dashboard is same-origin, other sites get nothing.
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    # ---- helpers -------------------------------------------------------------------------------
    def _reply(self, status, obj=None, close=False):
        body = b"" if obj is None else json.dumps(obj).encode("utf-8")
        self.send_response(status)
        if obj is not None:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        if close:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        self.wfile.write(body)

    def _host_ok(self) -> bool:
        hostname, _ = split_host_port(self.headers.get("Host", ""))
        if HOSTS is not None and HOSTS.allows(hostname):
            return True
        self._reply(403, {"ok": False, "error": "host not allowed (set OPTISORT_ALLOWED_HOSTS)"}, close=True)
        return False

    def _origin_ok(self) -> bool:
        origin = self.headers.get("Origin")
        if origin is None or origin_matches_host(origin, self.headers.get("Host", "")):
            return True
        self._reply(403, {"ok": False, "error": "cross-origin request refused"}, close=True)
        return False

    def _content_type_is(self, wanted: str) -> bool:
        got = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if got == wanted:
            return True
        self._reply(415, {"ok": False, "error": f"Content-Type must be {wanted}"}, close=True)
        return False

    def _body_length(self, limit: int):
        """Content-Length as an int in [0, limit], or None after answering 400 / 411 / 413."""
        raw = self.headers.get("Content-Length")
        if raw is None:
            self._reply(411, {"ok": False, "error": "Content-Length required"}, close=True)
            return None
        try:
            n = int(raw)
        except ValueError:
            n = -1
        if n < 0:
            self._reply(400, {"ok": False, "error": "bad Content-Length"}, close=True)
            return None
        if n > limit:
            self._reply(413, {"ok": False, "error": f"body larger than {limit} bytes"}, close=True)
            return None
        return n

    def do_GET(self):
        if not self._host_ok():
            return
        path = urllib.parse.urlsplit(self.path).path

        if path.startswith("/api/status"):
            data = json.dumps(STATE.snapshot()).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if path.startswith("/api/events"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "keep-alive")
            self.end_headers()

            q = BROADCASTER.subscribe()
            try:
                init_msg = json.dumps({"event": "BRIDGE_SNAPSHOT", **STATE.snapshot()})
                self.wfile.write(f"data: {init_msg}\n\n".encode("utf-8"))
                self.wfile.flush()
                while True:
                    try:
                        msg = q.get(timeout=10.0)
                        self.wfile.write(f"data: {msg}\n\n".encode("utf-8"))
                        self.wfile.flush()
                    except queue.Empty:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                BROADCASTER.unsubscribe(q)
            return

        if path.startswith("/traces/"):
            name = urllib.parse.unquote(path[len("/traces/"):])
            try:
                target = (TRACES_DIR / name).resolve()
                ok = target.parent == TRACES_DIR.resolve() and target.suffix == ".json" and target.is_file()
            except (ValueError, OSError):
                ok = False
            if ok:
                body = target.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Disposition", f'attachment; filename="{target.name}"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        if path == "/codelab" or path.startswith("/codelab/"):
            # Serve docs/codelab static tutorial
            root = (DOCS_DIR / "codelab").resolve()
            rel = urllib.parse.unquote(path[len("/codelab"):]).lstrip("/") or "index.html"
            try:
                target = (root / rel).resolve()
                ok = root in target.parents and target.is_file()  # a real parent check, not startswith
            except (ValueError, OSError):
                ok = False
            if ok:
                body = target.read_bytes()
                ctype = "text/html; charset=utf-8" if target.suffix == ".html" else "text/plain; charset=utf-8"
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        return super().do_GET()

    def do_HEAD(self):
        if self._host_ok():
            super().do_HEAD()

    def do_POST(self):
        if not self._host_ok() or not self._origin_ok():
            return
        path = urllib.parse.urlsplit(self.path).path

        if path.startswith("/api/frame"):
            if not self._content_type_is("application/octet-stream"):
                return
            length = self._body_length(MAX_FRAME_BYTES)
            if length is None:
                return
            if length == 0:
                self._reply(400, {"ok": False, "error": "empty frame"}, close=True)
                return
            payload = self.rfile.read(length)
            hdr = {
                "w": self.headers.get("X-Frame-W", "160"),
                "h": self.headers.get("X-Frame-H", "100"),
                "fmt": self.headers.get("X-Frame-Fmt", "RGBA"),
                "seq": self.headers.get("X-Frame-Seq", "0"),
                "ts_ns": self.headers.get("X-Frame-Ts-Ns", "0"),
                "live": self.headers.get("X-Frame-Live", "0") == "1",
                "gate": self.headers.get("X-Frame-Gate", "1"),
            }
            try:
                res = STATE.forward_frame(hdr, payload)
            except ValueError:
                res = {"forwarded": False, "error": "bad header"}
            self._reply(200, res)
            return

        if path.startswith("/api/cmd"):
            if not self._content_type_is("application/json"):
                return
            length = self._body_length(MAX_CMD_BYTES)
            if length is None:
                return
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                req = json.loads(raw.decode("utf-8"), parse_constant=_reject_constant)
                if not isinstance(req, dict):
                    raise ValueError("body must be a JSON object")
                resp = self._run_cmd(req)
            except (ValueError, UnicodeDecodeError, RecursionError) as exc:  # JSONDecodeError is a ValueError
                self._reply(400, {"ok": False, "error": f"bad request: {str(exc)[:120]}"})
                return
            except BadRequest as exc:
                self._reply(400, {"ok": False, "error": f"bad request: {exc}"})
                return
            self._reply(200, resp)
            return

        self._reply(404, {"ok": False, "error": "not found"})

    def _run_cmd(self, req: dict) -> dict:
        """Validates and executes one dashboard command. Raises BadRequest / ValueError on bad input."""
        action = req.get("action", "")
        if not isinstance(action, str):
            raise BadRequest("action must be a string")
        resp = {"ok": True}

        if action == "SET_MODE":
            # Kept for old clients: the target is chosen automatically now.
            STATE.sync_stress(STATE.stress_threads)
            resp.update(STATE.snapshot())
            BROADCASTER.publish({"event": "BRIDGE_SNAPSHOT", **STATE.snapshot()})

        elif action == "SET_STRESS":
            STATE.sync_stress(_num(req, "threads", 0, 0, 16))
            resp.update(STATE.snapshot())
            BROADCASTER.publish({"event": "BRIDGE_SNAPSHOT", **STATE.snapshot()})

        elif action == "RESET_STATS":
            STATE.reset_stats()
            resp.update(STATE.snapshot())

        elif action == "SET_BELT":
            STATE.set_belt(_num(req, "speed_mm_s", 2400, 50, 10000))

        elif action == "SYNC":
            t_client = _num(req, "t_client", 0, -1e15, 1e15, integer=False)
            link = STATE.live_link()
            sent = bool(link) and link.send_cmd({"cmd": "SYNC", "t_client": t_client})
            resp.update({"sent": sent, "target": link.name if link else None})

        elif action == "SET_VISION_MODE":
            STATE.vision_mode = "QNX" if req.get("mode") == "QNX" else "BROWSER"
            resp.update(STATE.snapshot())

        elif action == "CAPTURE_TRACE":
            started = STATE.start_trace(_num(req, "seconds", 2, 0.2, 10.0, integer=False))
            resp.update({"started": started, "trace": STATE.trace})

        elif action == "SCHEDULE_SORT":
            material = req.get("material", "METAL")
            if not isinstance(material, str) or len(material) > 16:
                raise BadRequest("material: expected a short string")
            res = STATE.schedule_sort(
                item_id=_num(req, "item_id", 0, 0, 2**31 - 1),
                material=material,
                nozzle=_num(req, "nozzle", 1, 0, 15),
                delay_us=_num(req, "delay_us", 250000, 0, 60_000_000),
            )
            resp.update(res)

        else:
            raise BadRequest(f"unknown action {action[:32]!r}")
        return resp


class ThreadedHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def server_bind(self):
        # HTTPServer.server_bind() calls socket.getfqdn(): a reverse DNS lookup that can block for many
        # seconds before the port opens when the network has no working DNS. The name is not used here.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


def maybe_spawn_non_rtos_daemon():
    # Check if :9101 is already listening
    try:
        s = socket.create_connection(("127.0.0.1", NON_RTOS_PORT), timeout=0.4)
        s.close()
        return None
    except Exception:
        pass

    if NON_RTOS_BIN.exists():
        env = os.environ.copy()
        if TOKEN:
            env["OPTISORT_TOKEN"] = TOKEN  # through the environment, never on the command line
        return subprocess.Popen(
            [str(NON_RTOS_BIN), "--port", str(NON_RTOS_PORT), "--stress", "4"],
            stdout=subprocess.DEVNULL,  # a PIPE nobody reads would eventually block the controller
            stderr=subprocess.DEVNULL,
            env=env,
        )
    return None


def stop_child(child):
    if child is None or child.poll() is not None:
        return
    child.terminate()
    try:
        child.wait(timeout=3)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


def _on_signal(signum, _frame):
    raise SystemExit(0)  # unwinds main(), whose finally block stops the spawned child


def main():
    global STATE, HOSTS
    child = None
    http_srv = https_srv = None
    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGHUP, _on_signal)
    try:
        child = maybe_spawn_non_rtos_daemon()
        STATE = ControllerBridgeState()
        time.sleep(0.4)
        STATE.sync_stress(4)

        HOSTS = HostPolicy(EXTRA_HOSTS)
        lan_ip = HOSTS.lan_ip()
        cert_file, key_file = ensure_tls_cert(lan_ip, CERTS_DIR, EXTRA_HOSTS)

        http_srv = ThreadedHTTPServer((HTTP_BIND, HTTP_PORT), BridgeHTTPHandler)
        https_srv = ThreadedHTTPServer((HTTPS_BIND, HTTPS_PORT), BridgeHTTPHandler)

        ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ssl_ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ssl_ctx.load_cert_chain(certfile=cert_file, keyfile=key_file)
        https_srv.socket = ssl_ctx.wrap_socket(https_srv.socket, server_side=True)

        threading.Thread(target=http_srv.serve_forever, daemon=True).start()
        threading.Thread(target=https_srv.serve_forever, daemon=True).start()

        print("======================================================================")
        print(" QNX-OptiSort XR | Industrial WebXR + Real-Time Actuator Bridge Ready")
        print("----------------------------------------------------------------------")
        print(f"  Mac Desktop Browser : http://localhost:{HTTP_PORT}   (bound to {HTTP_BIND})")
        print(f"  Meta Quest 3S WebXR : https://{lan_ip}:{HTTPS_PORT}   (bound to {HTTPS_BIND}; accept TLS prompt once)")
        print(f"  Interactive Codelab : http://localhost:{HTTP_PORT}/codelab/")
        print("----------------------------------------------------------------------")
        print(f"  Host dev build      : 127.0.0.1:{NON_RTOS_PORT} (UI development only, not timed)")
        print(f"  Live QNX 8.0 target : {QNX_HOST}:{QNX_PORT} (auto-connects on QEMU / Pi boot)")
        print(f"  Controller token    : {'set (OPTISORT_TOKEN)' if TOKEN else 'not set, no AUTH line is sent'}")
        print(f"  Allowed Host names  : localhost, 127.0.0.1, [::1], {lan_ip}"
              + (", " + ", ".join(EXTRA_HOSTS) if EXTRA_HOSTS else ""))
        print("======================================================================")
        sys.stdout.flush()

        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        pass
    finally:
        for srv in (http_srv, https_srv):
            if srv is not None:
                srv.server_close()
        stop_child(child)


if __name__ == "__main__":
    main()
