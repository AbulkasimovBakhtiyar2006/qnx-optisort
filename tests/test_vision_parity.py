"""JS/C parity: qnx/src/vision.c vs web/js/cv_pipeline.js on identical raw 160x100 RGBA sequences.

The C side is tests/harness/vision_parity_harness.c (includes vision.c, stubs the controller).
The JS side is the real cv_pipeline.js run by Node with a stubbed canvas (tests/harness/cv_runner.mjs).
Tolerances are tight (1e-6 on floating point values, bbox / material / nozzle / track ids exact);
they are not widened to make a case pass.
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest

import common
import scenes

HARNESS_C = os.path.join(common.TESTS_DIR, "harness", "vision_parity_harness.c")
RUNNER_JS = os.path.join(common.TESTS_DIR, "harness", "cv_runner.mjs")
CV_JS = os.path.join(common.ROOT, "web", "js", "cv_pipeline.js")

TOL = 1e-6
MAX_REPORTED = 6  # vision.c VISION events carry at most this many blobs

_state = {}


def setUpModule():
    if not common.have("node"):
        raise unittest.SkipTest("node is not installed (needed to run cv_pipeline.js)")
    tmp = tempfile.mkdtemp(prefix="optisort-parity-")
    _state["tmp"] = tmp
    exe = os.path.join(tmp, "vision_harness")
    proc = common.run([common.CC, "-O1", "-Wall", "-I", os.path.join(common.QNX_DIR, "src"),
                       HARNESS_C, "-lpthread", "-lm", "-o", exe])
    if proc.returncode != 0:
        raise RuntimeError("vision harness did not compile:\n" + proc.stdout)
    _state["exe"] = exe


def tearDownModule():
    shutil.rmtree(_state.get("tmp", ""), True)


def run_both(frames, name):
    path = os.path.join(_state["tmp"], name + ".bin")
    with open(path, "wb") as f:
        f.write(scenes.pack(frames))
    c = subprocess.run([_state["exe"], path], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
    if c.returncode != 0:
        raise RuntimeError("C harness failed: " + c.stderr)
    j = subprocess.run(["node", RUNNER_JS, CV_JS, path], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       universal_newlines=True)
    if j.returncode != 0:
        raise RuntimeError("node runner failed: " + j.stderr)
    cl = [json.loads(x) for x in c.stdout.splitlines() if x.strip()]
    jl = [json.loads(x) for x in j.stdout.splitlines() if x.strip()]
    assert len(cl) == len(jl) == len(frames), (len(cl), len(jl), len(frames))
    return cl, jl


def key(b):
    return (b["x0"], b["y0"], b["x1"], b["y1"], round(b["cx"], 6), round(b["cy"], 6))


def diff_blobs(cb, jb, live):
    """Human readable differences between the C blobs and the JS blobs of one frame."""
    out = []
    if live:
        # JS only exposes the first 6 blobs in live mode; compare those in order.
        cb = cb[:MAX_REPORTED]
        jb = jb[:MAX_REPORTED]
    else:
        cb = sorted(cb, key=key)
        jb = sorted(jb, key=key)
    if len(cb) != len(jb):
        out.append("blob count: C=%d JS=%d  C=%s JS=%s" % (
            len(cb), len(jb), [key(b) for b in cb], [key(b) for b in jb]))
    for c, j in zip(cb, jb):
        for f in ("x0", "y0", "x1", "y1", "material"):
            if c[f] != j[f]:
                out.append("%s: C=%r JS=%r (blob at %s)" % (f, c[f], j[f], key(c)))
        if j["nozzle"] is not None and c["nozzle"] != j["nozzle"]:
            out.append("nozzle: C=%r JS=%r (blob at %s)" % (c["nozzle"], j["nozzle"], key(c)))
        for f in ("cx", "cy", "conf", "spec", "sat"):
            if j.get(f) is None:
                continue
            if abs(c[f] - j[f]) > TOL:
                out.append("%s: C=%.9f JS=%.9f (blob at %s)" % (f, c[f], j[f], key(c)))
    return out


def diff_triggers(ct, jt):
    out = []
    ct = sorted(ct, key=lambda t: t["track_id"])
    jt = sorted(jt, key=lambda t: t["track_id"])
    if len(ct) != len(jt):
        out.append("trigger count: C=%s JS=%s" % (
            [(t["track_id"], t["material"], t["nozzle"]) for t in ct],
            [(t["track_id"], t["material"], t["nozzle"]) for t in jt]))
    for c, j in zip(ct, jt):
        for f in ("track_id", "material", "nozzle"):
            if c[f] != j[f]:
                out.append("trigger %s: C=%r JS=%r" % (f, c[f], j[f]))
        if abs(c["measured_x_m"] - j["measured_x_m"]) > 1e-6:
            out.append("trigger measured X: C=%.9f JS=%.9f" % (c["measured_x_m"], j["measured_x_m"]))
        if abs(c["conf"] - j["conf"]) > 5.1e-4:  # SORT_SCHEDULED prints the confidence with %.3f
            out.append("trigger conf: C=%.3f JS=%.6f" % (c["conf"], j["conf"]))
    return out


def compare_scene(frames, name):
    cl, jl = run_both(frames, name)
    problems = []
    for i, (cf, jf, (live, gate, _)) in enumerate(zip(cl, jl, frames)):
        for d in diff_blobs(cf["blobs"], jf["blobs"], live):
            problems.append("frame %d: %s" % (i + 1, d))
        if not live:
            for d in diff_triggers(cf["triggers"], jf["triggers"]):
                problems.append("frame %d: %s" % (i + 1, d))
        exp = min(cf["nb"], MAX_REPORTED)
        if cf["reported"] != exp:
            problems.append("frame %d: C VISION event reports %d blobs, expected min(%d, 6)" % (
                i + 1, cf["reported"], cf["nb"]))
    return cl, jl, problems


class ParityTests(unittest.TestCase):
    maxDiff = None

    def test_scenes_blobs_and_triggers(self):
        total_blobs = 0
        total_trig = 0
        for name, frames in scenes.scenes():
            with self.subTest(scene=name):
                cl, jl, problems = compare_scene(frames, name)
                total_blobs += sum(len(f["blobs"]) for f in cl)
                total_trig += sum(len(f["triggers"]) for f in cl)
                self.assertEqual(problems, [], "scene %s: C and JS disagree" % name)
        # sanity: the scenes actually exercise detection and triggering
        self.assertGreater(total_blobs, 100)
        self.assertGreater(total_trig, 5)

    def test_scenes_are_meaningful(self):
        """Guards against a vacuous pass: key scenes must produce what they are designed to produce."""
        by = dict(scenes.scenes())

        def go(n):
            return compare_scene(by[n], n)[0]

        for n, mat, noz in (("single_metal_crossing", "METAL", 1), ("single_plastic_crossing", "PLASTIC", 2),
                            ("single_hazard_crossing", "HAZARD", 3)):
            trig = [t for f in go(n) for t in f["triggers"]]
            self.assertEqual([(t["material"], t["nozzle"]) for t in trig], [(mat, noz)], n)
        self.assertEqual(sum(len(f["blobs"]) for f in go("empty_belt_nonlive")), 0)
        self.assertEqual(sum(len(f["triggers"]) for f in go("first_seen_x118_catchup")), 1)
        self.assertEqual(sum(len(f["triggers"]) for f in go("first_seen_x150_past_window")), 0)
        self.assertGreater(max(f["nb"] for f in go("ten_objects_one_frame")), 6)
        self.assertGreater(max(f["nb"] for f in go("live_mixed_objects")), 0)

    def test_vision_event_is_capped_at_six_blobs(self):
        by = dict(scenes.scenes())
        cl, _, _ = compare_scene(by["ten_objects_one_frame"], "cap6")
        self.assertEqual(cl[0]["nb"], 10)
        self.assertEqual(cl[0]["reported"], MAX_REPORTED)

    def test_known_difference_live_mode_gate(self):
        """DESIGN DIFFERENCE (documented): in live-camera mode the JS never runs the trigger gate, while
        vision.c runs it when the frame carries gate=1. Same live frames, gate on for C."""
        frames = []
        for x in range(14, 150, 9):
            fr = scenes.new_frame(bg=(92, 90, 95))
            scenes.rect(fr, x - 9, 40, 18, 16, scenes.jitter((200, 60, 50), x, 4))
            frames.append((True, True, fr))  # live=1, gate=1
        cl, jl = run_both(frames, "live_gate")
        c_trig = sum(len(f["triggers"]) for f in cl)
        j_trig = sum(len(f["triggers"]) for f in jl)
        self.assertEqual(j_trig, 0, "cv_pipeline.js must not trigger in live mode")
        self.assertGreaterEqual(c_trig, 1, "vision.c runs the gate for live frames when gate=1")
        for i, (cf, jf) in enumerate(zip(cl, jl)):
            self.assertEqual(diff_blobs(cf["blobs"], jf["blobs"], True), [], "frame %d" % (i + 1))

    def test_known_difference_capacity_limits(self):
        """DESIGN DIFFERENCE: vision.c has fixed arrays (MAX_BLOBS=64, MAX_TRACKS=32); the JS has no limit."""
        n_objects, frames = scenes.overflow_scene()
        cl, jl = run_both(frames, "overflow")
        self.assertGreater(n_objects, 64)
        self.assertEqual(len(jl[0]["blobs"]), n_objects, "JS sees every object")
        self.assertEqual(cl[0]["nb"], 64, "C stops at MAX_BLOBS")


if __name__ == "__main__":
    unittest.main()
