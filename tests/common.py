"""Shared helpers for the OptiSort test suite (Python 3.9 standard library only)."""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(TESTS_DIR)
QNX_DIR = os.path.join(ROOT, "qnx")
CC = os.environ.get("CC", "cc")

os.environ.setdefault("PYTHONDONTWRITEBYTECODE", "1")
sys.dont_write_bytecode = True


def free_port():
    """A port that was free a moment ago (bind to 0, read it, close)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def free_ports(n):
    socks, ports = [], []
    for _ in range(n):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.bind(("127.0.0.1", 0))
        socks.append(s)
        ports.append(s.getsockname()[1])
    for s in socks:
        s.close()
    return ports


def run(cmd, **kw):
    kw.setdefault("stdout", subprocess.PIPE)
    kw.setdefault("stderr", subprocess.STDOUT)
    kw.setdefault("universal_newlines", True)
    return subprocess.run(cmd, **kw)


def have(tool):
    return shutil.which(tool) is not None


def build_host_binary(build_dir, sanitize=False):
    """make -C qnx host BUILD_DIR=<build_dir> [CC_HOST='cc -fsanitize=address ...'] -> path to sorter_non_rtos.

    Never builds into the repository's build/ directory."""
    os.makedirs(build_dir, exist_ok=True)
    cc_host = CC
    if sanitize:
        cc_host = CC + " -fsanitize=address -fno-omit-frame-pointer -g"
    proc = run(["make", "-C", QNX_DIR, "host", "BUILD_DIR=" + build_dir, "CC_HOST=" + cc_host])
    if proc.returncode != 0:
        raise RuntimeError("host build failed (sanitize=%s):\n%s" % (sanitize, proc.stdout))
    path = os.path.join(build_dir, "sorter_non_rtos")
    if not os.path.isfile(path):
        raise RuntimeError("build produced no binary at " + path)
    return path


class LineClient:
    """Blocking TCP client for the newline-delimited JSON protocol with a line buffer."""

    def __init__(self, port, host="127.0.0.1", timeout=5.0):
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.buf = b""
        self.closed = False

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass

    def send_line(self, obj):
        data = obj if isinstance(obj, bytes) else (json.dumps(obj) + "\n").encode()
        self.sock.sendall(data)

    def send_raw(self, data):
        self.sock.sendall(data)

    def read_line(self, timeout):
        """Returns a decoded line, None on timeout, or raises EOFError when the peer closed."""
        deadline = time.monotonic() + timeout
        while b"\n" not in self.buf:
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            self.sock.settimeout(left)
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                return None
            except (ConnectionResetError, BrokenPipeError):
                self.closed = True
                raise EOFError("connection reset")
            if not chunk:
                self.closed = True
                raise EOFError("closed by peer")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return line.decode("utf-8", "replace")

    def read_event(self, timeout, want=None):
        """Next JSON event (optionally the next one with event == want). None on timeout."""
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            line = self.read_line(left)
            if line is None:
                return None
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if want is None or msg.get("event") == want:
                return msg

    def wait_closed(self, timeout):
        """Seconds until the peer closes the connection, or None if it stays open for `timeout`."""
        t0 = time.monotonic()
        while True:
            left = timeout - (time.monotonic() - t0)
            if left <= 0:
                return None
            try:
                line = self.read_line(left)
            except EOFError:
                return time.monotonic() - t0
            if line is None:
                return None


def wait_port(port, timeout=10.0, proc=None):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if proc is not None and proc.poll() is not None:
            return False
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.3).close()
            return True
        except OSError:
            time.sleep(0.05)
    return False


class TempDirMixin(object):
    def make_tmp(self, prefix="optisort-test-"):
        d = tempfile.mkdtemp(prefix=prefix)
        self.addCleanup(shutil.rmtree, d, True)
        return d
