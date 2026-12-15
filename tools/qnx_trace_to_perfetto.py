#!/usr/bin/env python3
"""
QNX-OptiSort XR — convert a QNX 8.0 kernel event trace into a Perfetto / Chrome JSON trace.

Pipeline:  tracelogger (on the QNX target)  ->  .kev
           traceprinter -f x.kev -o x.txt   (QNX SDP host tool)
           python3 tools/qnx_trace_to_perfetto.py x.txt [-o x.json]
           open https://ui.perfetto.dev and load x.json

Builds on the idea of the QNX sample https://gitlab.com/qnx/hypervisor/tools-for-qnx-hypervisor/perfetto
(which emits one instant event per kernel event on a single track) and turns the trace into:
  * one scheduling track per CPU: which thread ran when (all processes, named),
  * one state track per thread of OUR process (qnx_sorter_rt): RUNNING / READY / RECEIVE / ...,
  * instant markers for our kernel timers firing and the pulses our threads receive,
  * a summary of OUR actuator thread: READY->RUNNING scheduling latency and how often the CPU it
    started on had last been running one of our own stress workers.
Only our own process is analysed in detail; this measures our software, not QNX itself.

If the trace contains more than one process matching --process (for example a second controller
that was started with another binary name), each one is summarised separately under
"per_process" and a "warning" is added. The top-level actuator fields then describe the process
with the most actuator wakeups ("primary_pid"), never a mix of several controllers.
"""

import argparse
import json
import re
import statistics
import sys
from collections import defaultdict

EV_RE = re.compile(r"^t:0x([0-9a-fA-F]+)\s+CPU:(\d+)\s+(\S+)\s*:(\S+)\s*(.*)$")
KV_RE = re.compile(r"(\w+):(-?\w+)")
CONT_RE = re.compile(r"^\s+([\w>\-\[\]\(\)]+)\s*:(.*)$")
CPS_RE = re.compile(r"TRACE_CYCLES_PER_SEC::\s*(\d+)")

CPU_TRACKS_PID = 10_000_000  # synthetic Perfetto process holding one track per CPU


def parse(path):
    cycles_per_sec = None
    events = []
    cur = None
    with open(path, "r", errors="replace") as fh:
        for line in fh:
            line = line.rstrip("\n")
            if cycles_per_sec is None:
                m = CPS_RE.search(line)
                if m:
                    cycles_per_sec = int(m.group(1))
                    continue
            m = EV_RE.match(line)
            if m:
                cur = {
                    "cyc": int(m.group(1), 16),
                    "cpu": int(m.group(2)),
                    "cls": m.group(3),
                    "ev": m.group(4).split("/")[0],
                    "kv": dict(KV_RE.findall(m.group(5))),
                }
                events.append(cur)
                continue
            if cur is not None:
                c = CONT_RE.match(line)
                if c:
                    cur["kv"].setdefault(c.group(1).strip(), c.group(2).strip())
    if not cycles_per_sec:
        raise SystemExit("no TRACE_CYCLES_PER_SEC header: is this traceprinter output?")
    events.sort(key=lambda e: e["cyc"])
    return cycles_per_sec, events


def to_int(v, default=-1):
    try:
        return int(v, 0) if isinstance(v, str) else int(v)
    except (TypeError, ValueError):
        return default


def pct(sorted_vals, p):
    if not sorted_vals:
        return None
    k = min(len(sorted_vals) - 1, max(0, int(round(p / 100.0 * (len(sorted_vals) - 1)))))
    return sorted_vals[k]


def convert(path, proc_filter, actuator_name):
    cps, events = parse(path)
    if not events:
        raise SystemExit("no kernel events found")
    t0 = events[0]["cyc"]
    us = lambda cyc: (cyc - t0) * 1e6 / cps  # noqa: E731

    proc_names, thread_names = {}, {}
    for e in events:
        kv = e["kv"]
        if e["ev"] == "PROCCREATE_NAME" and "pid" in kv and "name" in kv:
            proc_names[to_int(kv["pid"])] = kv["name"]
        elif e["ev"] == "PROCTHREAD_NAME" and "pid" in kv and "tid" in kv and "name" in kv:
            thread_names[(to_int(kv["pid"]), to_int(kv["tid"]))] = kv["name"]

    ours = {pid for pid, name in proc_names.items() if proc_filter in name}

    # Older builds did not name their threads: per process, the actuator is its SCHED_FIFO
    # (policy 1) prio-63 thread.
    for pid in sorted(ours):
        if any(n == actuator_name for (p, _), n in thread_names.items() if p == pid):
            continue
        for e in events:
            kv = e["kv"]
            if e["cls"] == "THREAD" and to_int(kv.get("pid")) == pid and \
                    to_int(kv.get("priority")) == 63 and to_int(kv.get("policy")) == 1:
                thread_names[(pid, to_int(kv["tid"]))] = actuator_name
                break

    def label(pid, tid):
        tn = thread_names.get((pid, tid))
        pn = proc_names.get(pid, f"pid {pid}").rsplit("/", 1)[-1]
        return f"{pn}:{tn}" if tn else f"{pn}:{tid}"

    out = []
    # Track metadata
    out.append({"ph": "M", "name": "process_name", "pid": CPU_TRACKS_PID, "args": {"name": "CPU scheduling (all processes)"}})
    out.append({"ph": "M", "name": "process_sort_index", "pid": CPU_TRACKS_PID, "args": {"sort_index": 1}})
    for pid in sorted(ours):
        out.append({"ph": "M", "name": "process_name", "pid": pid, "args": {"name": f"{proc_names[pid]} (pid {pid}, ours)"}})
        out.append({"ph": "M", "name": "process_sort_index", "pid": pid, "args": {"sort_index": 0}})

    cpus = sorted({e["cpu"] for e in events})
    for c in cpus:
        out.append({"ph": "M", "name": "thread_name", "pid": CPU_TRACKS_PID, "tid": c, "args": {"name": f"CPU {c}"}})

    # 1) CPU scheduling slices: a THRUNNING on a CPU starts a slice that lasts until the next one.
    running = {}  # cpu -> (start_us, pid, tid, prio)
    end_us = us(events[-1]["cyc"])
    preemptions_of_stress = defaultdict(int)  # pid of the actuator -> count
    last_user = {}  # cpu -> (pid, tid) of the last non-kernel thread that ran there
    for e in events:
        if e["cls"] != "THREAD" or e["ev"] != "THRUNNING":
            continue
        kv = e["kv"]
        pid, tid, prio = to_int(kv.get("pid")), to_int(kv.get("tid")), to_int(kv.get("priority"))
        t = us(e["cyc"])
        prev = running.get(e["cpu"])
        if prev:
            ps, ppid, ptid, pprio = prev
            out.append({"ph": "X", "name": label(ppid, ptid), "cat": "sched", "pid": CPU_TRACKS_PID,
                        "tid": e["cpu"], "ts": ps, "dur": max(0.001, t - ps),
                        "args": {"pid": ppid, "tid": ptid, "prio": pprio}})
        # The timer pulse is delivered by a kernel thread (pid 1: clock_cpu_N) that runs between the
        # preempted thread and our actuator, so compare with the last user thread that ran on this
        # CPU. If the CPU went idle in between (pid 1 idle_cpu_N), nothing was preempted. Only a
        # stress worker of the SAME process counts.
        lu = last_user.get(e["cpu"])
        if pid in ours and thread_names.get((pid, tid)) == actuator_name and lu and lu[0] == pid \
                and (thread_names.get(lu) or "").startswith("stress_"):
            preemptions_of_stress[pid] += 1
        if pid != 1:
            last_user[e["cpu"]] = (pid, tid)
        elif (thread_names.get((pid, tid)) or "").startswith("idle"):
            last_user[e["cpu"]] = None
        running[e["cpu"]] = (t, pid, tid, prio)
    for cpu, (ps, ppid, ptid, pprio) in running.items():
        out.append({"ph": "X", "name": label(ppid, ptid), "cat": "sched", "pid": CPU_TRACKS_PID, "tid": cpu,
                    "ts": ps, "dur": max(0.001, end_us - ps), "args": {"pid": ppid, "tid": ptid, "prio": pprio}})

    # 2) Per-thread state tracks for our process + actuator latency.
    state = {}  # (pid, tid) -> (start_us, state, prio, cpu)
    ready_since = {}
    lat_by_pid = defaultdict(list)
    named_tids = set()
    for e in events:
        kv = e["kv"]
        pid = to_int(kv.get("pid"))
        if pid not in ours:
            continue
        t = us(e["cyc"])
        tid = to_int(kv.get("tid"))
        key = (pid, tid)
        if e["cls"] == "THREAD" and e["ev"].startswith("TH") and tid >= 0:
            if key not in named_tids:
                named_tids.add(key)
                out.append({"ph": "M", "name": "thread_name", "pid": pid, "tid": tid,
                            "args": {"name": thread_names.get(key, f"tid {tid}")}})
            st = e["ev"][2:]
            prev = state.get(key)
            if prev:
                ps, pst, pprio, pcpu = prev
                out.append({"ph": "X", "name": pst, "cat": "thread_state", "pid": pid, "tid": tid,
                            "ts": ps, "dur": max(0.001, t - ps), "args": {"prio": pprio}})
            state[key] = (t, st, to_int(kv.get("priority")), e["cpu"])
            if thread_names.get(key) == actuator_name:
                if st == "READY":
                    ready_since[key] = t
                elif st == "RUNNING" and key in ready_since:
                    lat_by_pid[pid].append(t - ready_since.pop(key))
        elif e["cls"] == "SYSTEM" and e["ev"] == "TIMER":
            out.append({"ph": "i", "s": "t", "name": "kernel timer fired", "cat": "timer", "pid": pid,
                        "tid": tid if tid >= 0 else 0, "ts": t, "args": dict(kv)})
        elif e["cls"] == "COMM" and e["ev"] in ("REC_PULSE", "SND_PULSE", "SND_PULSE_EXE"):
            out.append({"ph": "i", "s": "p", "name": e["ev"], "cat": "pulse", "pid": pid, "tid": 0, "ts": t,
                        "args": dict(kv)})
    for (pid, tid), (ps, pst, pprio, _) in state.items():
        out.append({"ph": "X", "name": pst, "cat": "thread_state", "pid": pid, "tid": tid, "ts": ps,
                    "dur": max(0.001, end_us - ps), "args": {"prio": pprio}})

    def proc_summary(pid):
        lat = sorted(lat_by_pid.get(pid, []))
        return {
            "name": proc_names[pid],
            "actuator_wakeups": len(lat),
            "actuator_ready_to_running_us": None if not lat else {
                "min": round(lat[0], 3),
                "median": round(statistics.median(lat), 3),
                "p99": round(pct(lat, 99), 3),
                "max": round(lat[-1], 3),
            },
            "actuator_preempted_our_stress_threads": preemptions_of_stress.get(pid, 0),
        }

    per_process = {str(p): proc_summary(p) for p in sorted(ours)}
    primary = max(sorted(ours), key=lambda p: len(lat_by_pid.get(p, [])), default=None)
    prim = per_process[str(primary)] if primary is not None else {
        "actuator_wakeups": 0, "actuator_ready_to_running_us": None, "actuator_preempted_our_stress_threads": 0}
    summary = {
        "trace": path,
        "duration_ms": round(end_us / 1000.0, 3),
        "cpus": len(cpus),
        "cycles_per_sec": cps,
        "events": len(events),
        "our_processes": {str(p): proc_names[p] for p in sorted(ours)},
        "our_threads": sorted({thread_names.get(k, str(k[1])) for k in named_tids}),
        "actuator_thread": actuator_name,
        "primary_pid": primary,
        "actuator_wakeups": prim["actuator_wakeups"],
        "actuator_ready_to_running_us": prim["actuator_ready_to_running_us"],
        "actuator_preempted_our_stress_threads": prim["actuator_preempted_our_stress_threads"],
        "per_process": per_process,
    }
    if not ours:
        summary["warning"] = f"no process whose name contains '{proc_filter}' in this trace"
    elif len(ours) > 1:
        summary["warning"] = (
            f"{len(ours)} processes match '{proc_filter}' ({', '.join(f'{p}={proc_names[p]}' for p in sorted(ours))}): "
            f"the top-level actuator numbers describe pid {primary} only; see per_process. "
            "Stop the other controller before capturing.")
        print("WARNING: " + summary["warning"], file=sys.stderr)
    return {"traceEvents": out, "displayTimeUnit": "ns", "otherData": summary}, summary


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("traceprinter_txt", help="output of: traceprinter -f trace.kev -o trace.txt")
    ap.add_argument("-o", "--out", help="output JSON (default: <input>.json)")
    ap.add_argument("--process", default="qnx_sorter_rt", help="substring of our process name")
    ap.add_argument("--actuator", default="actuator_rt", help="name of the actuator thread")
    args = ap.parse_args()

    trace, summary = convert(args.traceprinter_txt, args.process, args.actuator)
    out_path = args.out or (args.traceprinter_txt.rsplit(".", 1)[0] + ".json")
    with open(out_path, "w") as fh:
        json.dump(trace, fh, separators=(",", ":"))
    with open(out_path.rsplit(".", 1)[0] + ".summary.json", "w") as fh:
        json.dump(summary, fh, indent=2)
    json.dump({"perfetto_json": out_path, **summary}, sys.stdout, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
