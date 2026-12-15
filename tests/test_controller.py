"""Integration tests for the C controller (host dev build, qnx/src/qnx_sorter_rt.c).

The binary is built into a temp directory (make -C qnx host BUILD_DIR=<tmp>), once plain and once with
AddressSanitizer, and started on a random free port. Every test runs against both builds.
Contract tests for features that are still being implemented are NOT skipped: they fail until the
feature exists.
"""
import json
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import unittest

import common
import scenes

SECRET = "SECRET"
_builds = {}


def setUpModule():
    tmp = tempfile.mkdtemp(prefix="optisort-ctl-")
    _builds["tmp"] = tmp
    for name, san in (("plain", False), ("asan", True)):
        try:
            _builds[name] = common.build_host_binary(os.path.join(tmp, "build_" + name), sanitize=san)
        except Exception as exc:  # report once per class in setUpClass
            _builds[name] = exc


def tearDownModule():
    shutil.rmtree(_builds.get("tmp", ""), True)


def frame_with_object(material, x=118, y=50, seed=1):
    fr = scenes.new_frame()
    scenes.draw_material(fr, material, x, y, seed=seed)
    return bytes(fr)


def frame_header(**kw):
    h = {"cmd": "FRAME", "w": 160, "h": 100, "fmt": "RGBA", "len": 64000, "seq": 1, "ts_ns": 0, "live": 0, "gate": 1}
    h.update(kw)
    return (json.dumps(h, separators=(",", ":")) + "\n").encode()


class ControllerCases(object):
    """Mixin: concrete classes set BUILD to 'plain' or 'asan'."""
    BUILD = None
    TOKEN = None

    @classmethod
    def setUpClass(cls):
        b = _builds.get(cls.BUILD)
        if isinstance(b, Exception) or b is None:
            raise RuntimeError("controller build '%s' failed: %s" % (cls.BUILD, b))
        cls.binary = b

    # ---- process management -------------------------------------------------
    def start(self, token=None, extra=()):
        self.port = common.free_port()
        self.logpath = os.path.join(self.make_dir(), "controller.log")
        self.logf = open(self.logpath, "wb")
        env = dict(os.environ)
        env.pop("OPTISORT_TOKEN", None)
        env["ASAN_OPTIONS"] = "abort_on_error=0:detect_leaks=0"
        cmd = [self.binary, "--port", str(self.port), "--bind", "127.0.0.1", "--no-gpio"]
        if token is not None:
            cmd += ["--token", token]
        cmd += list(extra)
        self.proc = subprocess.Popen(cmd, stdout=self.logf, stderr=subprocess.STDOUT, env=env)
        self.addCleanup(self.stop)
        if not common.wait_port(self.port, 10.0, self.proc):
            self.stop()
            raise AssertionError("controller did not start; log:\n" + self.log())
        return self.port

    def make_dir(self):
        d = tempfile.mkdtemp(prefix="optisort-ctlrun-")
        self.addCleanup(shutil.rmtree, d, True)
        return d

    def log(self):
        try:
            self.logf.flush()
            with open(self.logpath, "rb") as f:
                return f.read().decode("utf-8", "replace")[-4000:]
        except OSError:
            return ""

    def stop(self):
        p = getattr(self, "proc", None)
        if p is None:
            return
        if p.poll() is None:
            p.terminate()
            try:
                p.wait(3)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
        self.logf.close()
        self.proc = None

    def assert_alive(self, what=""):
        rc = self.proc.poll()
        self.assertIsNone(rc, "controller died (rc=%r) %s\n--- log ---\n%s" % (rc, what, self.log()))
        self.assertNotIn("AddressSanitizer", self.log(), "ASan report in the controller log")

    def connect(self, authed=True, timeout=5.0):
        c = common.LineClient(self.port, timeout=timeout)
        self.addCleanup(c.close)
        if self.TOKEN is not None and authed:
            c.send_line({"cmd": "AUTH", "token": self.TOKEN})
            ev = c.read_event(5.0, "AUTH")
            self.assertIsNotNone(ev, "no AUTH reply")
            self.assertTrue(ev.get("ok"), ev)
        return c

    def sync(self, c, marker, timeout=3.0):
        c.send_line({"cmd": "SYNC", "t_client": marker})
        deadline = time.monotonic() + timeout
        while True:
            ev = c.read_event(max(0.01, deadline - time.monotonic()), "SYNC")
            if ev is None:
                return None
            if ev.get("t_client") == marker:
                return ev


class OpenController(ControllerCases):
    def setUp(self):
        self.start()

    # ---- STATUS / SYNC --------------------------------------------------------
    def test_status_on_connect_and_sync(self):
        c = self.connect()
        st = c.read_event(3.0, "STATUS")
        self.assertIsNotNone(st, "no STATUS right after connecting")
        for k in ("rtos", "os", "total_fired", "avg_jitter_us", "max_jitter_us", "belt_speed_m_s", "caps", "vision"):
            self.assertIn(k, st)
        self.assertFalse(st["rtos"])
        c.send_line({"cmd": "STATUS"})
        self.assertIsNotNone(c.read_event(3.0, "STATUS"))
        s1 = self.sync(c, 12345.5)
        self.assertIsNotNone(s1, "no SYNC reply")
        self.assertEqual(s1["t_client"], 12345.5)
        s2 = self.sync(c, 7)
        self.assertGreater(s2["t_qnx_ns"], s1["t_qnx_ns"], "t_qnx_ns must be monotonic")
        self.assertGreater(s1["t_qnx_ns"], 0)
        self.assert_alive()

    def test_auth_line_answered_when_no_token_is_set(self):
        c = self.connect()
        c.send_line({"cmd": "AUTH", "token": "whatever"})
        ev = c.read_event(3.0, "AUTH")
        self.assertIsNotNone(ev)
        self.assertTrue(ev["ok"])

    # ---- end to end: FRAME -> VISION -> SORT_SCHEDULED -> FIRE_NOZZLE ------------
    def _end_to_end(self, material, nozzle):
        c = self.connect()
        c.send_line(frame_header(seq=7))
        c.send_raw(frame_with_object(material))
        events = {}
        deadline = time.monotonic() + 6.0
        while len(events) < 3 and time.monotonic() < deadline:
            ev = c.read_event(max(0.05, deadline - time.monotonic()))
            if ev is not None and ev.get("event") in ("VISION", "SORT_SCHEDULED", "FIRE_NOZZLE"):
                events.setdefault(ev["event"], ev)
        self.assertIn("VISION", events, "no VISION event")
        self.assertEqual(events["VISION"]["frame"], 7)
        blobs = events["VISION"]["blobs"]
        self.assertEqual(len(blobs), 1, blobs)
        self.assertEqual((blobs[0]["material"], blobs[0]["nozzle"]), (material, nozzle))
        self.assertIn("SORT_SCHEDULED", events, "frame did not trigger a sort")
        ss = events["SORT_SCHEDULED"]
        self.assertEqual((ss["material"], ss["nozzle"]), (material, nozzle))
        self.assertTrue(ss["ok"])
        self.assertIn("FIRE_NOZZLE", events, "nozzle never fired")
        fire = events["FIRE_NOZZLE"]
        self.assertEqual((fire["material"], fire["nozzle"], fire["item_id"]), (material, nozzle, ss["item_id"]))
        self.assertEqual(fire["origin"], "QNX_VISION")
        self.assertFalse(fire["rtos"])
        self.assertFalse(fire.get("late_decision", False), "an on-time frame must not be a late decision")
        self.assertLess(fire["abs_jitter_us"], 250000.0, "host build fired absurdly late")
        self.assert_alive()

    def test_metal_end_to_end(self):
        self._end_to_end("METAL", 1)

    def test_plastic_end_to_end(self):
        self._end_to_end("PLASTIC", 2)

    def test_hazard_end_to_end(self):
        self._end_to_end("HAZARD", 3)

    def test_schedule_sort_command_fires(self):
        c = self.connect()
        c.send_line({"cmd": "SCHEDULE_SORT", "item_id": 42, "material": "METAL", "nozzle": 2, "delay_us": 50000})
        fire = c.read_event(3.0, "FIRE_NOZZLE")
        self.assertIsNotNone(fire)
        self.assertEqual((fire["item_id"], fire["nozzle"], fire["material"]), (42, 2, "METAL"))
        self.assertEqual(fire["origin"], "BRIDGE")

    # ---- late decisions ---------------------------------------------------------
    def test_late_frame_reports_real_lateness(self):
        c = self.connect()
        s = self.sync(c, 1.0)
        self.assertIsNotNone(s)
        t_qnx = s["t_qnx_ns"]
        t_sync_wall = time.monotonic()
        ts = t_qnx - 2000000000  # captured 2 s ago on the controller's clock
        c.send_line(frame_header(seq=3, ts_ns=ts))
        c.send_raw(frame_with_object("METAL"))
        ss = fire = None
        deadline = time.monotonic() + 8.0
        while (fire is None or ss is None) and time.monotonic() < deadline:
            ev = c.read_event(max(0.05, deadline - time.monotonic()))
            if ev is None:
                continue
            if ev.get("event") == "SORT_SCHEDULED" and ss is None:
                ss = ev
            elif ev.get("event") == "FIRE_NOZZLE":
                fire = ev
        fire_wall = time.monotonic()
        self.assertIsNotNone(ss, "no SORT_SCHEDULED")
        self.assertIsNotNone(fire, "no FIRE_NOZZLE for a late frame")
        travel_us = ss["travel_us"]
        # target = ts + travel; the controller fires as soon as it can, so lateness = now - target
        lo = 2000000.0 - travel_us
        hi = lo + (fire_wall - t_sync_wall) * 1e6 + 150000.0
        self.assertGreater(fire["abs_jitter_us"], 1000000.0, "lateness not reported (jitter was clamped?)")
        self.assertGreaterEqual(fire["abs_jitter_us"], lo - 5000.0, fire)
        self.assertLessEqual(fire["abs_jitter_us"], hi, fire)
        self.assertAlmostEqual(abs(fire["jitter_us"]), fire["abs_jitter_us"], delta=0.02)
        self.assertGreater(fire["jitter_us"], 0, "a late fire must have positive (actual - target) jitter")
        self.assertIs(fire.get("late_decision"), True, fire)
        self.assertEqual(fire["item_id"], ss["item_id"])
        self.assert_alive()

    # ---- a client that never reads ---------------------------------------------------
    def test_non_reading_client_is_cut_off_and_next_client_served(self):
        a = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        a.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        a.connect(("127.0.0.1", self.port))
        self.addCleanup(a.close)
        a.settimeout(0.2)
        ping = b'{"cmd":"PING"}\n'
        t0 = time.monotonic()
        sent = 0
        while sent < 20000 and time.monotonic() - t0 < 3.0:
            try:
                a.send(ping * 100)
                sent += 100
            except socket.timeout:
                break  # our own send buffer is full: the controller stopped reading or is stuck writing
            except OSError:
                break
        t1 = time.monotonic()
        b = common.LineClient(self.port, timeout=10.0)
        self.addCleanup(b.close)
        got = None
        deadline = t1 + 8.0
        while got is None and time.monotonic() < deadline:
            try:
                b.send_line({"cmd": "SYNC", "t_client": 999})
            except OSError:
                break
            try:
                ev = b.read_event(1.0, "SYNC")
            except EOFError:
                break
            if ev is not None and ev.get("t_client") == 999:
                got = ev
        waited = time.monotonic() - t1
        self.assertIsNotNone(got, "second client was not served (waited %.1f s, %d PINGs sent)" % (waited, sent))
        self.assertLess(waited, 6.0, "second client served only after %.1f s" % waited)
        self.assert_alive()

    # ---- malformed / hostile FRAMEs -------------------------------------------------------
    def _after_hostile_input(self, c):
        """Either the connection still works or it is cleanly closed; then a new connection must work."""
        alive = True
        try:
            ev = self.sync(c, 31337, timeout=3.0)
            alive = ev is not None
        except (EOFError, OSError):
            alive = False
        self.assert_alive("after hostile input")
        c.close()
        c2 = self.connect()
        self.assertIsNotNone(c2.read_event(3.0, "STATUS"), "new connection got no STATUS")
        self.assertIsNotNone(self.sync(c2, 4242), "new connection not served")
        self.assert_alive()
        c2.close()
        return alive

    def test_overflowing_frame_dimensions_do_not_crash(self):
        h = 20009
        w = 16000 * pow(20009, -1, 2 ** 62) % 2 ** 62
        c = self.connect()
        hdr = frame_header(w=w, h=h, len=64000, seq=9)
        c.send_line(hdr)
        try:
            c.send_raw(bytes(64000))
        except OSError:
            pass  # closing early is a clean answer
        self._after_hostile_input(c)

    def test_oversized_len_does_not_crash(self):
        for ln in (1228801, 5000000, 2 ** 40, 2 ** 63 - 1, -5):
            with self.subTest(len=ln):
                c = self.connect()
                c.send_line(frame_header(len=ln))
                if 0 < ln <= 6000000:
                    try:
                        c.send_raw(bytes(ln))
                    except OSError:
                        pass
                self._after_hostile_input(c)

    def test_mismatching_len_is_consumed_and_ignored(self):
        c = self.connect()
        c.send_line(frame_header(w=160, h=100, len=1000))
        c.send_raw(bytes(1000))
        ev = self.sync(c, 555)
        self.assertIsNotNone(ev, "controller did not recover after a frame whose len != w*h*4")
        c.send_line(frame_header(w=0, h=-3, len=64000))
        c.send_raw(bytes(64000))
        self.assertIsNotNone(self.sync(c, 556))
        self.assert_alive()

    def test_garbage_lines_do_not_crash(self):
        c = self.connect()
        c.send_raw(b"\x00\xff\xfe not json\n" + b"{" * 9000 + b"\n" + b'{"cmd":"SET_STRESS","threads":"x"}\n')
        self.assertIsNotNone(self.sync(c, 77))
        self.assert_alive()


class TokenController(ControllerCases):
    TOKEN = SECRET

    def setUp(self):
        self.start(token=SECRET)

    def test_first_line_auth_ok_then_status(self):
        c = common.LineClient(self.port)
        self.addCleanup(c.close)
        c.send_line({"cmd": "AUTH", "token": SECRET})
        first = c.read_event(3.0)
        self.assertEqual(first, {"event": "AUTH", "ok": True})
        self.assertIsNotNone(c.read_event(3.0, "STATUS"), "STATUS must follow a successful AUTH")
        self.assertIsNotNone(self.sync(c, 1.5))
        self.assert_alive()

    def test_wrong_token_is_refused_and_closed(self):
        c = common.LineClient(self.port)
        self.addCleanup(c.close)
        c.send_line({"cmd": "AUTH", "token": "WRONG"})
        first = c.read_event(3.0)
        self.assertEqual(first, {"event": "AUTH", "ok": False})
        self.assertIsNotNone(c.wait_closed(3.0), "connection stayed open after a wrong token")
        self.assert_alive()

    def test_missing_auth_first_line_is_refused_and_closed(self):
        c = common.LineClient(self.port)
        self.addCleanup(c.close)
        c.send_line({"cmd": "PING"})
        first = c.read_event(3.0)
        self.assertIsNotNone(first, "no answer to an unauthenticated command")
        self.assertEqual(first.get("event"), "AUTH")
        self.assertIs(first.get("ok"), False)
        self.assertIsNotNone(c.wait_closed(3.0), "connection stayed open without AUTH")
        # and no data leaked in between
        self.assert_alive()

    def test_token_prefix_and_empty_token_are_refused(self):
        for tok in ("SECRE", "SECRETX", ""):
            with self.subTest(token=tok):
                c = common.LineClient(self.port)
                self.addCleanup(c.close)
                c.send_line({"cmd": "AUTH", "token": tok})
                ev = c.read_event(3.0)
                self.assertEqual(ev, {"event": "AUTH", "ok": False})
                self.assertIsNotNone(c.wait_closed(3.0))

    def test_silent_connection_is_closed_in_about_3_seconds(self):
        c = common.LineClient(self.port)
        self.addCleanup(c.close)
        t0 = time.monotonic()
        lines = []
        closed_at = None
        while time.monotonic() - t0 < 7.0:
            try:
                line = c.read_line(7.0 - (time.monotonic() - t0))
            except EOFError:
                closed_at = time.monotonic() - t0
                break
            if line is not None:
                lines.append(line)
        self.assertIsNotNone(closed_at, "silent connection was never closed")
        self.assertGreaterEqual(closed_at, 2.0, "closed too early (%.2f s)" % closed_at)
        self.assertLessEqual(closed_at, 5.0, "closed too late (%.2f s)" % closed_at)
        for ln in lines:
            self.assertNotIn('"STATUS"', ln, "controller sent STATUS to an unauthenticated client")
        self.assert_alive()

    def test_nothing_is_sent_before_auth(self):
        c = common.LineClient(self.port)
        self.addCleanup(c.close)
        self.assertIsNone(c.read_line(1.0), "controller talked to an unauthenticated connection")

    def test_bad_token_does_not_disturb_connected_client(self):
        good = self.connect()
        self.assertIsNotNone(good.read_event(3.0, "STATUS"))
        bad = common.LineClient(self.port)
        self.addCleanup(bad.close)
        bad.send_line({"cmd": "AUTH", "token": "WRONG"})
        # the connected client keeps working while the bad one knocks
        self.assertIsNotNone(self.sync(good, 1001), "authenticated client was disturbed by a wrong token")
        time.sleep(0.5)
        self.assertIsNotNone(self.sync(good, 1002), "authenticated client was disturbed by a wrong token")
        good.send_line({"cmd": "SCHEDULE_SORT", "item_id": 5, "material": "METAL", "nozzle": 1, "delay_us": 30000})
        self.assertIsNotNone(good.read_event(3.0, "FIRE_NOZZLE"))
        good.close()
        # once it is the bad client's turn it must be refused and closed
        ev = bad.read_event(5.0)
        self.assertEqual(ev, {"event": "AUTH", "ok": False})
        self.assertIsNotNone(bad.wait_closed(3.0))
        self.assert_alive()

    def test_silent_extra_connection_does_not_disturb_connected_client(self):
        good = self.connect()
        silent = common.LineClient(self.port)
        self.addCleanup(silent.close)
        for i in range(4):
            time.sleep(1.0)
            self.assertIsNotNone(self.sync(good, 2000 + i), "authenticated client was disturbed (t=%d s)" % (i + 1))
        self.assert_alive()


def _mk(base, build, name):
    return type(name, (base, unittest.TestCase), {"BUILD": build})


ControllerOpenPlain = _mk(OpenController, "plain", "ControllerOpenPlain")
ControllerOpenASan = _mk(OpenController, "asan", "ControllerOpenASan")
ControllerTokenPlain = _mk(TokenController, "plain", "ControllerTokenPlain")
ControllerTokenASan = _mk(TokenController, "asan", "ControllerTokenASan")

if __name__ == "__main__":
    unittest.main()
