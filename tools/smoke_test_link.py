#!/usr/bin/env python3
"""
QNX-OptiSort XR — end-to-end smoke test of the controller link (no browser needed).

Connects to a running controller (QNX target or host dev build), checks STATUS and SYNC, then
streams synthetic 160x100 RGBA "belt camera" frames in which a metal-grey, a plastic-green and
a battery-red object cross the optical trigger gate. Expects the on-target vision to classify
them (VISION), schedule them (SORT_SCHEDULED) and the actuator to fire them (FIRE_NOZZLE).

    python3 tools/smoke_test_link.py [--host 127.0.0.1] [--port 9100] [--token SECRET]

If the controller was started with a token (--token / OPTISORT_TOKEN), pass the same one with
--token or the OPTISORT_TOKEN variable: it is sent as the first line of the connection.
"""
import argparse
import json
import os
import socket
import sys
import threading
import time

W, H = 160, 100
OBJECTS = [  # (material we expect, RGB)
    ("METAL", (200, 204, 210)),
    ("PLASTIC", (40, 200, 90)),
    ("HAZARD", (220, 70, 40)),
]


def make_frame(obj_x, rgb):
    buf = bytearray(W * H * 4)
    for i in range(W * H):
        buf[i * 4:i * 4 + 4] = b"\x26\x26\x2a\xff"  # dark rubber belt, luma ~38
    if rgb is not None:
        x0, y0 = int(obj_x) - 7, 42
        for y in range(y0, y0 + 16):
            for x in range(max(0, x0), min(W, x0 + 14)):
                o = (y * W + x) * 4
                buf[o:o + 4] = bytes((*rgb, 255))
    return bytes(buf)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=9100)
    ap.add_argument("--token", default=os.environ.get("OPTISORT_TOKEN", ""),
                    help="controller token (default: $OPTISORT_TOKEN); sent as the AUTH line first")
    args = ap.parse_args()

    s = socket.create_connection((args.host, args.port), timeout=5)
    s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    events = []
    stop = threading.Event()

    def reader():
        buf = b""
        s.settimeout(0.5)
        while not stop.is_set():
            try:
                chunk = s.recv(65536)
            except socket.timeout:
                continue
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                try:
                    events.append(json.loads(line))
                except ValueError:
                    print("bad line:", line[:200])

    th = threading.Thread(target=reader, daemon=True)
    th.start()

    def send(obj):
        s.sendall((json.dumps(obj) + "\n").encode())

    if args.token:
        send({"cmd": "AUTH", "token": args.token})  # must be the first line of the connection
    send({"cmd": "PING"})
    send({"cmd": "SYNC", "t_client": 1234.5})
    send({"cmd": "SET_BELT", "speed_mm_s": 2400})
    send({"cmd": "SET_STRESS", "threads": 4})
    time.sleep(0.5)

    seq = 0
    for _, rgb in OBJECTS:
        for x in range(60, 140, 6):  # crosses gate_px = 98
            seq += 1
            payload = make_frame(x, rgb)
            hdr = {"cmd": "FRAME", "w": W, "h": H, "fmt": "RGBA", "len": len(payload),
                   "seq": seq, "ts_ns": 0, "live": 0, "gate": 1}
            s.sendall((json.dumps(hdr) + "\n").encode() + payload)
            time.sleep(0.075)
        for _ in range(4):  # empty belt so the track ends
            seq += 1
            payload = make_frame(0, None)
            hdr = {"cmd": "FRAME", "w": W, "h": H, "fmt": "RGBA", "len": len(payload),
                   "seq": seq, "ts_ns": 0, "live": 0, "gate": 1}
            s.sendall((json.dumps(hdr) + "\n").encode() + payload)
            time.sleep(0.075)
    time.sleep(2.0)
    send({"cmd": "STATUS"})
    time.sleep(0.5)
    stop.set()
    s.close()

    by = {}
    for e in events:
        by.setdefault(e.get("event"), []).append(e)
    status = by.get("STATUS", [{}])[-1]
    auth = by.get("AUTH")
    if auth and not auth[-1].get("ok"):
        print("RESULT: FAIL (the controller rejected the token)")
        sys.exit(1)
    print("os:", status.get("os"))
    print("caps:", status.get("caps"), "hw:", status.get("hw"))
    print("vision:", status.get("vision"))
    print("SYNC:", by.get("SYNC"))
    print("VISION events:", len(by.get("VISION", [])), "TELEMETRY:", len(by.get("TELEMETRY", [])))
    sched = by.get("SORT_SCHEDULED", [])
    fires = [f for f in by.get("FIRE_NOZZLE", []) if f.get("origin") == "QNX_VISION"]
    for e in sched:
        print("SORT_SCHEDULED", e["material"], "nozzle", e["nozzle"], "travel_us", e["travel_us"],
              "latency_us", e["latency_us"])
    for f in fires:
        print("FIRE_NOZZLE", f["material"], "nozzle", f["nozzle"], "jitter_us", f["jitter_us"], "gpio", f["gpio"])

    got = [e["material"] for e in sched]
    expected = [m for m, _ in OBJECTS]
    ok = got == expected and len(fires) == len(expected) and by.get("SYNC") and status.get("caps")
    print("RESULT:", "PASS" if ok else f"FAIL (scheduled {got}, fired {len(fires)})")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
