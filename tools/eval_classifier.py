#!/usr/bin/env python3
"""
Measure the on-target PIXEL classifier (qnx/src/vision.c) on a labelled image folder.

    python3 tools/eval_classifier.py DATASET [--json] [--bg R,G,B]

DATASET is the layout written by qnx/src/frame_dump.c: folders metal/ plastic/ hazard/ unknown/
with PPM (P6) crops, sorted by hand afterwards (see tools/train_tflite_classifier.py). The folder
name is the true label. The real C classifier is used: a small harness that #includes vision.c is
compiled with $CC (default cc) and every crop is classified by its segment_and_classify().

HOW A CROP IS FED TO THE CLASSIFIER (limitation): the classifier works on a whole 160x100 frame
(segmentation + blob statistics), but the dataset holds tight crops (blob box + 15 % padding).
Each crop is pasted, centred, onto a belt-coloured 160x100 frame (--bg, default 28,30,34) and the
frame is run through the normal belt-mode segmentation. The largest blob found is the prediction.
Consequences: (1) the padding pixels of the crop are kept, so a crop whose surroundings are
brighter than the belt can merge with its background and change the blob statistics; (2) crops
larger than the belt band (150x68 px) are shrunk with nearest-neighbour; (3) objects that are
too small or too faint to be segmented count as "no object found". Results therefore approximate,
but are not identical to, what the controller does on a live frame. Live-camera mode is not evaluated.

NOT REAL-WORLD ACCURACY: the numbers describe only the images in DATASET. If those are synthetic
or generated images they say nothing about accuracy on real objects and cameras.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
W, H = 160, 100
CLASSES = ["metal", "plastic", "hazard"]
TRUTHS = CLASSES + ["unknown"]
PRED_NAMES = {"METAL": "metal", "PLASTIC": "plastic", "HAZARD": "hazard"}
DISCLAIMER = ("These numbers describe only the images in the given dataset. If they are synthetic or "
              "generated images, they are NOT real-world accuracy.")

HARNESS = r'''
#include "vision.c"
uint64_t monotonic_ns(void) { return 1; }
void optisort_name_thread(const char *n) { (void)n; }
void optisort_set_prio(int a, int b) { (void)a; (void)b; }
void send_json_line(const char *l) { (void)l; }
int schedule_sort_abs(int i, const char *m, int n, uint64_t t, const char *o) { (void)i;(void)m;(void)n;(void)t;(void)o; return 0; }
void belt_geometry_get(belt_geometry_t *o) { memset(o, 0, sizeof(*o)); }
void hw_servo_point(int n) { (void)n; }
bool frame_dump_begin(uint32_t s, int n) { (void)s; (void)n; return false; }
void frame_dump_full(const uint8_t *r, int w, int h, uint32_t s) { (void)r;(void)w;(void)h;(void)s; }
void frame_dump_blob(const uint8_t *r, int w, int h, int a, int b, int c, int d, const char *m, uint32_t s, int i) { (void)r;(void)w;(void)h;(void)a;(void)b;(void)c;(void)d;(void)m;(void)s;(void)i; }
int frame_dump_status_json(char *b, size_t n) { if (n) b[0] = 0; return 0; }
int main(void) {
    static uint8_t fr[VISION_W * VISION_H * 4];
    vision_init();
    while (fread(fr, 1, sizeof(fr), stdin) == sizeof(fr)) {
        int nb = segment_and_classify(fr, false);
        printf("%d", nb);
        int best = -1;
        for (int i = 0; i < nb; i++) if (best < 0 || g_blobs[i].area_px > g_blobs[best].area_px) best = i;
        if (best >= 0) printf(" %s %d %.6f", g_blobs[best].material, g_blobs[best].area_px, g_blobs[best].confidence);
        printf("\n");
    }
    return 0;
}
'''


def read_ppm(path):
    with open(path, "rb") as f:
        data = f.read()
    pos = 0
    toks = []
    while len(toks) < 4:
        while pos < len(data) and data[pos:pos + 1].isspace():
            pos += 1
        if data[pos:pos + 1] == b"#":
            while pos < len(data) and data[pos:pos + 1] != b"\n":
                pos += 1
            continue
        start = pos
        while pos < len(data) and not data[pos:pos + 1].isspace():
            pos += 1
        toks.append(data[start:pos])
    pos += 1  # single whitespace after maxval
    if toks[0] != b"P6":
        raise ValueError("not a P6 PPM")
    w, h, mx = int(toks[1]), int(toks[2]), int(toks[3])
    if mx != 255 or w <= 0 or h <= 0 or len(data) - pos < w * h * 3:
        raise ValueError("unsupported or truncated PPM")
    return w, h, data[pos:pos + w * h * 3]


def compose_frame(w, h, rgb, bg):
    """Paste the crop (shrunk if needed) centred on a belt-coloured 160x100 RGBA frame."""
    max_w, max_h = 150, 68
    if w > max_w or h > max_h:
        s = min(max_w / float(w), max_h / float(h))
        nw, nh = max(1, int(w * s)), max(1, int(h * s))
        out = bytearray(nw * nh * 3)
        for y in range(nh):
            sy = y * h // nh
            for x in range(nw):
                sx = x * w // nw
                out[(y * nw + x) * 3:(y * nw + x) * 3 + 3] = rgb[(sy * w + sx) * 3:(sy * w + sx) * 3 + 3]
        w, h, rgb = nw, nh, bytes(out)
    fr = bytearray(bytes(bg + (255,)) * (W * H))
    x0, y0 = (W - w) // 2, (H - h) // 2
    for y in range(h):
        for x in range(w):
            i = ((y0 + y) * W + x0 + x) * 4
            fr[i:i + 3] = rgb[(y * w + x) * 3:(y * w + x) * 3 + 3]
    return bytes(fr)


def collect(dataset):
    items, skipped = [], []
    for name in sorted(os.listdir(dataset)):
        d = os.path.join(dataset, name)
        if not os.path.isdir(d) or name.lower() not in TRUTHS:
            continue
        for fn in sorted(os.listdir(d)):
            if fn.lower().endswith(".ppm"):
                items.append((name.lower(), os.path.join(d, fn)))
    return items, skipped


def build_harness(tmp):
    src = os.path.join(tmp, "eval_harness.c")
    exe = os.path.join(tmp, "eval_harness")
    with open(src, "w") as f:
        f.write(HARNESS)
    cc = os.environ.get("CC", "cc")
    r = subprocess.run([cc, "-O1", "-I", os.path.join(ROOT, "qnx", "src"), src, "-lpthread", "-lm", "-o", exe],
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True)
    if r.returncode != 0:
        raise RuntimeError("could not compile the vision harness:\n" + r.stdout)
    return exe


def evaluate(dataset, bg):
    items, _ = collect(dataset)
    unreadable, frames, kept = [], [], []
    for truth, path in items:
        try:
            w, h, rgb = read_ppm(path)
            frames.append(compose_frame(w, h, rgb, bg))
            kept.append((truth, path))
        except (ValueError, OSError, IndexError) as exc:
            unreadable.append("%s: %s" % (path, exc))
    with tempfile.TemporaryDirectory(prefix="optisort-eval-") as tmp:
        exe = build_harness(tmp)
        r = subprocess.run([exe], input=b"".join(frames), stdout=subprocess.PIPE)
    lines = r.stdout.decode().splitlines()
    if len(lines) != len(kept):
        raise RuntimeError("harness returned %d results for %d images" % (len(lines), len(kept)))
    cols = CLASSES + ["none"]
    conf = {t: {c: 0 for c in cols} for t in TRUTHS}
    multi = 0
    for (truth, path), line in zip(kept, lines):
        parts = line.split()
        if int(parts[0]) > 1:
            multi += 1
        pred = PRED_NAMES.get(parts[1], "none") if len(parts) > 1 else "none"
        conf[truth][pred] += 1
    per = {}
    for c in CLASSES:
        tp = conf[c][c]
        fp = sum(conf[t][c] for t in TRUTHS if t != c)
        support = sum(conf[c].values())
        per[c] = {"support": support, "tp": tp, "fp": fp, "fn": support - tp,
                  "precision": tp / float(tp + fp) if tp + fp else None,
                  "recall": tp / float(support) if support else None}
    return {
        "disclaimer": DISCLAIMER,
        "images": len(kept), "unreadable": unreadable,
        "confusion_rows_truth_cols_predicted": conf,
        "per_class": per,
        "hazard_recall": per["hazard"]["recall"],
        "hazard_missed": per["hazard"]["fn"],
        "no_object_found": sum(conf[t]["none"] for t in TRUTHS),
        "no_object_found_by_class": {t: conf[t]["none"] for t in TRUTHS},
        "images_with_several_blobs": multi,
        "mode": "belt, crop pasted on a %d,%d,%d frame, largest blob = prediction" % bg,
    }


def fmt(x):
    return "n/a" if x is None else "%.1f%%" % (100.0 * x)


def print_report(res):
    cols = CLASSES + ["none"]
    print("NOTE: " + res["disclaimer"])
    print("Images evaluated: %d   unreadable: %d" % (res["images"], len(res["unreadable"])))
    for u in res["unreadable"][:5]:
        print("  unreadable " + u)
    hz = res["per_class"]["hazard"]
    print("\n*** HAZARD RECALL: %s  (%d of %d hazard images found; %d missed) ***" % (
        fmt(res["hazard_recall"]), hz["tp"], hz["support"], hz["fn"]))
    print("\nConfusion matrix (rows = true folder, columns = predicted; none = no object found)")
    print("%-10s" % "" + "".join("%9s" % c for c in cols))
    for t in TRUTHS:
        print("%-10s" % t + "".join("%9d" % res["confusion_rows_truth_cols_predicted"][t][c] for c in cols))
    print("\n%-10s %9s %9s %9s %8s" % ("class", "precision", "recall", "support", "missed"))
    for c in CLASSES:
        p = res["per_class"][c]
        print("%-10s %9s %9s %9d %8d" % (c, fmt(p["precision"]), fmt(p["recall"]), p["support"], p["fn"]))
    print("\nImages with no object found: %d  %s" % (res["no_object_found"], res["no_object_found_by_class"]))
    print("Images where several blobs were found: %d" % res["images_with_several_blobs"])
    print("Precision counts unknown/ images predicted as a class as false positives.")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("dataset")
    ap.add_argument("--json", action="store_true", help="print the result as JSON")
    ap.add_argument("--bg", default="28,30,34", help="belt colour R,G,B the crops are pasted on")
    a = ap.parse_args(argv)
    if not os.path.isdir(a.dataset):
        ap.error("not a directory: " + a.dataset)
    bg = tuple(int(v) for v in a.bg.split(","))
    res = evaluate(a.dataset, bg)
    if a.json:
        print(json.dumps(res, indent=2))
    else:
        print_report(res)
    return 0


if __name__ == "__main__":
    sys.exit(main())
