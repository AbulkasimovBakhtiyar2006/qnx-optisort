"""Tests for server/bridge_server.py, run from a temp copy of the project parts it needs
(the real certs/ and build/ are never touched). Random free ports for every listener."""
import http.client
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest

import common

SERVER_SRC = os.path.join(common.ROOT, "server", "bridge_server.py")


def _w(path, text):
    with open(path, "w") as f:
        f.write(text)


class FakeController(object):
    """Accepts connections, records the first line of each, answers AUTH / PING like the controller."""

    def __init__(self):
        self.srv = socket.socket()
        self.srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.srv.bind(("127.0.0.1", 0))
        self.srv.listen(5)
        self.port = self.srv.getsockname()[1]
        self.first_lines = []
        self.conns = []
        self.running = True
        self.lock = threading.Lock()
        self.acceptor = threading.Thread(target=self._accept, daemon=True)
        self.acceptor.start()

    def _accept(self):
        while self.running:
            try:
                c, _ = self.srv.accept()
            except OSError:
                return
            self.conns.append(c)
            threading.Thread(target=self._serve, args=(c,), daemon=True).start()

    def _serve(self, c):
        buf = b""
        first = True
        try:
            while True:
                d = c.recv(4096)
                if not d:
                    return
                buf += d
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    if first:
                        with self.lock:
                            self.first_lines.append(line.decode("utf-8", "replace"))
                        first = False
                    try:
                        cmd = json.loads(line).get("cmd")
                    except ValueError:
                        continue
                    if cmd == "AUTH":
                        c.sendall(b'{"event":"AUTH","ok":true}\n')
                    elif cmd == "PING":
                        c.sendall(b'{"event":"STATUS","rtos":false,"os":"fake"}\n')
        except OSError:
            pass

    def drop_all(self):
        for c in self.conns:
            try:
                c.shutdown(socket.SHUT_RDWR)
                c.close()
            except OSError:
                pass
        self.conns = []

    def close(self):
        self.running = False
        # On Linux close() alone does not wake a thread blocked in accept(); left behind, it can take
        # the connection meant for the next test's controller once the descriptor is reused.
        try:
            self.srv.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass  # macOS: a listening socket is "not connected"; there close() wakes accept()
        self.srv.close()
        self.acceptor.join(2)
        self.drop_all()


class BridgeBase(common.TempDirMixin):
    TOKEN = None
    SLOW_DNS = False

    def setUp(self):
        if not common.have("openssl"):
            self.skipTest("openssl not installed (the bridge creates its TLS certificate with it)")
        root = self.make_tmp("optisort-bridge-")
        self.root = root
        for d in ("server", "web/js", "docs/codelab", "docs/codelab_secret", "build/traces", "certs", "scripts"):
            os.makedirs(os.path.join(root, d))
        shutil.copy(SERVER_SRC, os.path.join(root, "server", "bridge_server.py"))
        _w(os.path.join(root, "web", "index.html"), "<html>index</html>")
        _w(os.path.join(root, "docs", "codelab", "index.html"), "<html>codelab</html>")
        _w(os.path.join(root, "docs", "codelab_secret", "secret.txt"), "TOP-SECRET-SIBLING")
        _w(os.path.join(root, "build", "traces", "ok.json"), '{"trace":"ok"}')
        _w(os.path.join(root, "build", "secret.json"), '{"secret":"outside traces"}')
        self.http, self.https, self.posix, self.qnx_unused = common.free_ports(4)
        self.fake = FakeController()
        self.addCleanup(self.fake.close)
        env = {k: v for k, v in os.environ.items() if not k.startswith("OPTISORT_")}
        env.update({
            "OPTISORT_HTTP_PORT": str(self.http), "OPTISORT_HTTPS_PORT": str(self.https),
            "OPTISORT_POSIX_PORT": str(self.posix), "OPTISORT_QNX_PORT": str(self.fake.port),
            "OPTISORT_CERTS_DIR": os.path.join(root, "certs"), "PYTHONDONTWRITEBYTECODE": "1",
        })
        if self.TOKEN:
            env["OPTISORT_TOKEN"] = self.TOKEN
        if self.SLOW_DNS:  # reverse lookups hang, as on a network without working DNS
            _w(os.path.join(root, "sitecustomize.py"),
               "import socket, time\nsocket.gethostbyaddr = lambda host: time.sleep(60)\n")
            env["PYTHONPATH"] = root
        self.logpath = os.path.join(root, "bridge.log")
        self.logf = open(self.logpath, "wb")
        self.proc = subprocess.Popen([sys.executable, os.path.join(root, "server", "bridge_server.py")],
                                     cwd=root, env=env, stdout=self.logf, stderr=subprocess.STDOUT)
        self.addCleanup(self.stop)
        if not common.wait_port(self.http, 20.0, self.proc):
            self.fail("bridge did not start:\n" + self.log())

    def log(self):
        self.logf.flush()
        return open(self.logpath, "rb").read().decode("utf-8", "replace")[-3000:]

    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        self.logf.close()

    def req(self, method, path, body=None, headers=None, host=None):
        """Raw-ish request: returns (status, headers dict (lower-case), body bytes). Path is sent as given."""
        h = {"Host": host or "127.0.0.1:%d" % self.http}
        h.update(headers or {})
        conn = http.client.HTTPConnection("127.0.0.1", self.http, timeout=10)
        try:
            conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            for k, v in h.items():
                conn.putheader(k, v)
            if body is not None:
                conn.putheader("Content-Length", str(len(body)))
            conn.endheaders()
            if body:
                try:
                    conn.send(body)
                except OSError:
                    pass  # server answered and closed early (413)
            r = conn.getresponse()
            return r.status, {k.lower(): v for k, v in r.getheaders()}, r.read()
        finally:
            conn.close()

    def post_cmd(self, obj, headers=None, raw=None):
        body = raw if raw is not None else json.dumps(obj).encode()
        hh = {"Content-Type": "application/json"}
        hh.update(headers or {})
        return self.req("POST", "/api/cmd", body, hh)


class BridgeTests(BridgeBase, unittest.TestCase):
    def test_no_wildcard_cors(self):
        st, h, _ = self.req("GET", "/api/status")
        self.assertEqual(st, 200)
        self.assertNotIn("access-control-allow-origin", h)
        st, h, _ = self.req("GET", "/", headers={"Origin": "http://evil.example"})
        self.assertNotEqual(h.get("access-control-allow-origin"), "*")

    def test_foreign_origin_post_is_403(self):
        st, _, _ = self.post_cmd({"action": "SET_BELT", "speed_mm_s": 3000}, {"Origin": "http://evil.example"})
        self.assertEqual(st, 403)
        st, _, _ = self.post_cmd({"action": "SET_BELT", "speed_mm_s": 3000},
                                 {"Origin": "http://127.0.0.1:%d" % (self.http + 1)})
        self.assertEqual(st, 403, "same host, different port is a different origin")
        st, _, body = self.req("GET", "/api/status")
        self.assertEqual(json.loads(body)["belt_speed_mm_s"], 2400, "refused POST must not change state")

    def test_same_origin_post_works(self):
        origin = "http://127.0.0.1:%d" % self.http
        st, _, body = self.post_cmd({"action": "SET_BELT", "speed_mm_s": 3000}, {"Origin": origin})
        self.assertEqual(st, 200, body)
        st, _, body = self.req("GET", "/api/status")
        self.assertEqual(json.loads(body)["belt_speed_mm_s"], 3000)
        st, _, _ = self.post_cmd({"action": "SYNC", "t_client": 1.5})  # no Origin (curl, scripts)
        self.assertEqual(st, 200)

    def test_unknown_host_is_refused(self):
        for host in ("evil.example", "evil.example:%d" % self.http, "127.0.0.1.evil.example"):
            with self.subTest(host=host):
                st, _, body = self.req("GET", "/api/status", host=host)
                self.assertIn(st, (400, 403, 421), (host, st))
                self.assertNotIn(b"belt_speed_mm_s", body)
        st, _, _ = self.req("GET", "/api/status", host="localhost:%d" % self.http)
        self.assertEqual(st, 200)

    def test_malformed_json_and_numbers_give_400(self):
        st, _, _ = self.post_cmd(None, raw=b"{not json")
        self.assertEqual(st, 400)
        st, _, _ = self.post_cmd(None, raw=b"[1,2,3]")
        self.assertEqual(st, 400)
        for obj in ({"action": "SET_STRESS", "threads": "abc"},
                    {"action": "SET_BELT", "speed_mm_s": "fast"},
                    {"action": "SET_BELT", "speed_mm_s": None},
                    {"action": "SCHEDULE_SORT", "item_id": 1, "nozzle": "x", "delay_us": 1000},
                    {"action": "SYNC", "t_client": "nan-ish"}):
            with self.subTest(obj=obj):
                st, _, _ = self.post_cmd(obj)
                self.assertEqual(st, 400, obj)
        st, _, _ = self.req("GET", "/api/status")
        self.assertEqual(st, 200, "bridge must survive bad input")

    def test_cmd_body_over_64kb_gives_413(self):
        big = json.dumps({"action": "SYNC", "pad": "x" * 70000}).encode()
        st, _, _ = self.post_cmd(None, raw=big)
        self.assertEqual(st, 413)
        ok = json.dumps({"action": "SYNC", "pad": "x" * 1000}).encode()
        st, _, _ = self.post_cmd(None, raw=ok)
        self.assertEqual(st, 200)

    def test_path_traversal_is_refused(self):
        st, _, body = self.req("GET", "/traces/ok.json")
        self.assertEqual((st, body), (200, b'{"trace":"ok"}'))
        st, _, body = self.req("GET", "/codelab/")
        self.assertEqual(st, 200)
        self.assertIn(b"codelab", body)
        attempts = [
            "/traces/../secret.json", "/traces/..%2fsecret.json", "/traces/%2e%2e/secret.json",
            "/traces/..%2f..%2fserver%2fbridge_server.py", "/traces/....//secret.json",
            "/codelab/../codelab_secret/secret.txt", "/codelab/..%2fcodelab_secret%2fsecret.txt",
            "/codelab/%2e%2e/codelab_secret/secret.txt", "/codelab/../../server/bridge_server.py",
            "/codelab/..%2f..%2fserver%2fbridge_server.py", "/codelab/%2e%2e%2f%2e%2e%2fserver%2fbridge_server.py",
        ]
        for path in attempts:
            with self.subTest(path=path):
                st, _, body = self.req("GET", path)
                self.assertNotEqual(st, 200, "traversal served a file: %s" % path)
                for marker in (b"TOP-SECRET-SIBLING", b"outside traces", b"ThreadedHTTPServer"):
                    self.assertNotIn(marker, body)


class BridgeTokenTests(BridgeBase, unittest.TestCase):
    TOKEN = "SECRET"

    def _wait_first_lines(self, n, timeout=8.0):
        t0 = time.monotonic()
        while time.monotonic() - t0 < timeout:
            with self.fake.lock:
                if len(self.fake.first_lines) >= n:
                    return list(self.fake.first_lines)
            time.sleep(0.1)
        with self.fake.lock:
            return list(self.fake.first_lines)

    def test_auth_line_is_first_on_every_controller_connection(self):
        lines = self._wait_first_lines(1)
        self.assertGreaterEqual(len(lines), 1, "bridge never connected to the fake controller")
        self.assertEqual(json.loads(lines[0]), {"cmd": "AUTH", "token": "SECRET"})
        self.fake.drop_all()  # force a reconnect
        lines = self._wait_first_lines(2, 10.0)
        self.assertGreaterEqual(len(lines), 2, "bridge did not reconnect")
        for ln in lines:
            self.assertEqual(json.loads(ln), {"cmd": "AUTH", "token": "SECRET"}, lines)

    def test_token_is_not_exposed_over_http(self):
        self._wait_first_lines(1)
        st, _, body = self.req("GET", "/api/status")
        self.assertNotIn(b"SECRET", body)


class BridgeNoTokenTests(BridgeBase, unittest.TestCase):
    def test_no_auth_line_without_token(self):
        t0 = time.monotonic()
        while time.monotonic() - t0 < 8.0 and not self.fake.first_lines:
            time.sleep(0.1)
        self.assertTrue(self.fake.first_lines, "bridge never connected")
        self.assertNotEqual(json.loads(self.fake.first_lines[0]).get("cmd"), "AUTH")


class BridgeSlowDnsTests(BridgeBase, unittest.TestCase):
    SLOW_DNS = True

    def test_starts_without_reverse_dns(self):
        st, _, _ = self.req("GET", "/api/status")  # setUp fails if the port does not open in time
        self.assertEqual(st, 200)


if __name__ == "__main__":
    unittest.main()
