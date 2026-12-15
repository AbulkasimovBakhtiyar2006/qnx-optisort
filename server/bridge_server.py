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
"""

import http.server
import json
import os
import queue
import socket
import ssl
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT_DIR / "web"
DOCS_DIR = ROOT_DIR / "docs"
CERTS_DIR = ROOT_DIR / "certs"
NON_RTOS_BIN = ROOT_DIR / "build" / "sorter_non_rtos"
TRACES_DIR = ROOT_DIR / "build" / "traces"
TRACE_SCRIPT = ROOT_DIR / "scripts" / "trace_qnx8.sh"
MAX_FRAME_BYTES = 640 * 480 * 4

HTTP_PORT = int(os.environ.get("OPTISORT_HTTP_PORT", "8080"))
HTTPS_PORT = int(os.environ.get("OPTISORT_HTTPS_PORT", "8443"))
QNX_HOST = os.environ.get("OPTISORT_QNX_HOST", "127.0.0.1")  # a Raspberry Pi on the LAN works too
QNX_PORT = int(os.environ.get("OPTISORT_QNX_PORT", "9100"))
NON_RTOS_PORT = int(os.environ.get("OPTISORT_POSIX_PORT", "9101"))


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


def ensure_tls_cert(lan_ip: str):
    CERTS_DIR.mkdir(parents=True, exist_ok=True)
    cert_file = CERTS_DIR / "cert.pem"
    key_file = CERTS_DIR / "key.pem"
    if cert_file.exists() and key_file.exists():
        return str(cert_file), str(key_file)

    san = f"DNS:localhost,IP:127.0.0.1,IP:{lan_ip}"
    cmd = [
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", str(key_file),
        "-out", str(cert_file),
        "-days", "30",
        "-subj", "/CN=QNX-OptiSort-XR",
        "-addext", f"subjectAltName={san}",
    ]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return str(cert_file), str(key_file)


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
                with self._lock:
                    self.sock = s
                    self.connected = True
                self.send_cmd({"cmd": "PING"})
                if self.on_connect:
                    self.on_connect(self)
                BROADCASTER.publish({
                    "event": "LINK_STATE",
                    "target": self.name,
                    "connected": True,
                    "port": self.port,
                })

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
                            msg["target"] = self.name
                            msg["live_binary"] = True
                            if msg.get("event") == "STATUS":
                                msg["connected"] = True
                                self.last_status = msg
                            BROADCASTER.publish(msg)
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
            time.sleep(1.2)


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
        cmd = {
            "cmd": "FRAME",
            "w": int(hdr.get("w", 160)),
            "h": int(hdr.get("h", 100)),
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


class BridgeHTTPHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def log_message(self, fmt, *args):
        # Keep console clean during high-frequency sorting telemetry
        if self.path.startswith(("/api/cmd", "/api/events", "/api/frame", "/api/status")):
            return
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        if self.path.startswith("/api/status"):
            data = json.dumps(STATE.snapshot()).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if self.path.startswith("/api/events"):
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

        if self.path.startswith("/traces/"):
            name = self.path[len("/traces/"):].split("?", 1)[0]
            target = (TRACES_DIR / name).resolve()
            if (target.parent == TRACES_DIR.resolve() and target.suffix == ".json" and target.is_file()):
                body = target.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Disposition", f'attachment; filename="{target.name}"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()
            return

        if self.path.startswith("/codelab"):
            # Serve docs/codelab static tutorial
            rel = self.path[len("/codelab"):].lstrip("/") or "index.html"
            target = (DOCS_DIR / "codelab" / rel).resolve()
            if str(target).startswith(str((DOCS_DIR / "codelab").resolve())) and target.is_file():
                body = target.read_bytes()
                ctype = "text/html; charset=utf-8" if target.suffix == ".html" else "text/plain; charset=utf-8"
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

        return super().do_GET()

    def do_POST(self):
        if self.path.startswith("/api/frame"):
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_FRAME_BYTES:
                self.send_response(413)
                self.end_headers()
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
            out = json.dumps(res).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return

        if self.path.startswith("/api/cmd"):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                req = json.loads(raw.decode("utf-8"))
            except Exception:
                req = {}

            action = req.get("action", "")
            resp = {"ok": True}

            if action == "SET_MODE":
                # Kept for old clients: the target is chosen automatically now.
                STATE.sync_stress(STATE.stress_threads)
                resp.update(STATE.snapshot())
                BROADCASTER.publish({"event": "BRIDGE_SNAPSHOT", **STATE.snapshot()})

            elif action == "SET_STRESS":
                STATE.sync_stress(int(req.get("threads", 0)))
                resp.update(STATE.snapshot())
                BROADCASTER.publish({"event": "BRIDGE_SNAPSHOT", **STATE.snapshot()})

            elif action == "RESET_STATS":
                STATE.reset_stats()
                resp.update(STATE.snapshot())

            elif action == "SET_BELT":
                STATE.set_belt(int(req.get("speed_mm_s", 2400)))

            elif action == "SYNC":
                link = STATE.live_link()
                sent = bool(link) and link.send_cmd({"cmd": "SYNC", "t_client": float(req.get("t_client", 0))})
                resp.update({"sent": sent, "target": link.name if link else None})

            elif action == "SET_VISION_MODE":
                STATE.vision_mode = "QNX" if req.get("mode") == "QNX" else "BROWSER"
                resp.update(STATE.snapshot())

            elif action == "CAPTURE_TRACE":
                started = STATE.start_trace(max(0.2, min(10.0, float(req.get("seconds", 2)))))
                resp.update({"started": started, "trace": STATE.trace})

            elif action == "SCHEDULE_SORT":
                res = STATE.schedule_sort(
                    item_id=req.get("item_id", 0),
                    material=req.get("material", "METAL"),
                    nozzle=req.get("nozzle", 1),
                    delay_us=req.get("delay_us", 250000),
                )
                resp.update(res)

            out = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            return

        self.send_response(404)
        self.end_headers()


class ThreadedHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def maybe_spawn_non_rtos_daemon():
    # Check if :9101 is already listening
    try:
        s = socket.create_connection(("127.0.0.1", NON_RTOS_PORT), timeout=0.4)
        s.close()
        return None
    except Exception:
        pass

    if NON_RTOS_BIN.exists():
        proc = subprocess.Popen(
            [str(NON_RTOS_BIN), "--port", str(NON_RTOS_PORT), "--stress", "4"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        time.sleep(0.3)
        return proc
    return None


def main():
    global STATE
    child = maybe_spawn_non_rtos_daemon()
    STATE = ControllerBridgeState()
    time.sleep(0.4)
    STATE.sync_stress(4)

    lan_ip = get_lan_ip()
    cert_file, key_file = ensure_tls_cert(lan_ip)

    http_srv = ThreadedHTTPServer(("0.0.0.0", HTTP_PORT), BridgeHTTPHandler)
    https_srv = ThreadedHTTPServer(("0.0.0.0", HTTPS_PORT), BridgeHTTPHandler)

    ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ssl_ctx.load_cert_chain(certfile=cert_file, keyfile=key_file)
    https_srv.socket = ssl_ctx.wrap_socket(https_srv.socket, server_side=True)

    t_http = threading.Thread(target=http_srv.serve_forever, daemon=True)
    t_https = threading.Thread(target=https_srv.serve_forever, daemon=True)
    t_http.start()
    t_https.start()

    print("======================================================================")
    print(" QNX-OptiSort XR | Industrial WebXR + Real-Time Actuator Bridge Ready")
    print("----------------------------------------------------------------------")
    print(f"  Mac Desktop Browser : http://localhost:{HTTP_PORT}")
    print(f"  Meta Quest 3S WebXR : https://{lan_ip}:{HTTPS_PORT}   (Accept TLS prompt once)")
    print(f"  Interactive Codelab : http://localhost:{HTTP_PORT}/codelab/")
    print("----------------------------------------------------------------------")
    print(f"  Host dev build      : 127.0.0.1:{NON_RTOS_PORT} (UI development only, not timed)")
    print(f"  Live QNX 8.0 target : {QNX_HOST}:{QNX_PORT} (auto-connects on QEMU / Pi boot)")
    print("======================================================================")
    sys.stdout.flush()

    try:
        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        pass
    finally:
        if child:
            child.terminate()


if __name__ == "__main__":
    main()
