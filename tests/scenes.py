"""Deterministic synthetic 160x100 RGBA frame sequences (seeded) for the parity test and tools tests."""
import random
import struct

W, H = 160, 100
BELT = (28, 30, 34)  # dark rubber belt: max < 68 and sat < 0.28, so it is background in belt mode

METAL = (168, 170, 176)
PLASTIC = (40, 190, 110)
HAZARD = (215, 70, 40)


def new_frame(bg=BELT):
    return bytearray(bytes(bg + (255,)) * (W * H))


def put(frame, x, y, rgb):
    if 0 <= x < W and 0 <= y < H:
        i = (y * W + x) * 4
        frame[i] = max(0, min(255, int(rgb[0])))
        frame[i + 1] = max(0, min(255, int(rgb[1])))
        frame[i + 2] = max(0, min(255, int(rgb[2])))
        frame[i + 3] = 255


def rect(frame, x0, y0, w, h, color):
    """color: (r,g,b) or callable(x, y) -> (r,g,b)."""
    for y in range(y0, y0 + h):
        for x in range(x0, x0 + w):
            put(frame, x, y, color(x, y) if callable(color) else color)


def ellipse(frame, cx, cy, rx, ry, color):
    for y in range(int(cy - ry), int(cy + ry) + 1):
        for x in range(int(cx - rx), int(cx + rx) + 1):
            if ((x - cx) / float(rx)) ** 2 + ((y - cy) / float(ry)) ** 2 <= 1.0:
                put(frame, x, y, color(x, y) if callable(color) else color)


def metal_texture(seed):
    rng = random.Random(seed)

    def f(x, y):
        v = 168 + rng.randint(-10, 10)
        if rng.random() < 0.3:  # specular glints
            v = 235
        return (v, v + 2, v + 8)
    return f


def jitter(color, seed, amp=6):
    rng = random.Random(seed)
    return lambda x, y: tuple(c + rng.randint(-amp, amp) for c in color)


def add_noise(frame, rng, amp, only_bright=False):
    """Uniform integer noise per channel. only_bright: leave the dark belt untouched (objects only)."""
    for i in range(0, len(frame), 4):
        if only_bright and max(frame[i], frame[i + 1], frame[i + 2]) <= 68:
            continue
        for c in range(3):
            frame[i + c] = max(0, min(255, frame[i + c] + rng.randint(-amp, amp)))


def draw_material(frame, kind, cx, cy, seed, shape="rect", size=(18, 14)):
    base = {"METAL": METAL, "PLASTIC": PLASTIC, "HAZARD": HAZARD}[kind]
    col = metal_texture(seed) if kind == "METAL" else jitter(base, seed)
    w, h = size
    if shape == "rect":
        rect(frame, int(cx - w // 2), int(cy - h // 2), w, h, col)
    else:
        ellipse(frame, cx, cy, w / 2.0, h / 2.0, col)


def pack(frames):
    """frames: list of (live, gate, rgba_bytes) -> binary input for both runners."""
    out = [struct.pack("<I", len(frames))]
    for i, (live, gate, data) in enumerate(frames):
        assert len(data) == W * H * 4
        out.append(struct.pack("<BBHI", 1 if live else 0, 1 if gate else 0, 0, i + 1))
        out.append(bytes(data))
    return b"".join(out)


def sweep_frame(items, y=50, w=16, h=12, x_start=8, pitch=25):
    """One frame with uniform swatches next to each other. items: list of (r,g,b) or callable colours."""
    fr = new_frame()
    for i, col in enumerate(items):
        rect(fr, x_start + i * pitch, y - h // 2, w, h, col)
    return fr


def scenes():
    """Returns an ordered dict-like list of (name, [ (live, gate, bytes), ... ])."""
    S = []

    # --- empty belts ---
    S.append(("empty_belt_nonlive", [(False, True, new_frame()) for _ in range(3)]))
    S.append(("empty_belt_live", [(True, False, new_frame(bg=(90, 90, 92))) for _ in range(3)]))

    # --- single object per material, crossing the gate (moving 9 px / frame) ---
    for n, kind in enumerate(("METAL", "PLASTIC", "HAZARD")):
        frames = []
        for k, x in enumerate(range(14, 150, 9)):
            fr = new_frame()
            draw_material(fr, kind, x, 50, seed=100 + n * 50 + k)
            frames.append((False, True, fr))
        S.append(("single_%s_crossing" % kind.lower(), frames))

    # elliptical objects too
    for n, kind in enumerate(("METAL", "PLASTIC", "HAZARD")):
        frames = []
        for k, x in enumerate(range(20, 150, 11)):
            fr = new_frame()
            draw_material(fr, kind, x, 40 + n * 10, seed=300 + n * 50 + k, shape="ellipse", size=(20, 16))
            frames.append((False, True, fr))
        S.append(("ellipse_%s_crossing" % kind.lower(), frames))

    # --- several objects at once, different speeds and rows ---
    frames = []
    for k in range(18):
        fr = new_frame()
        draw_material(fr, "METAL", 10 + k * 8, 28, seed=500 + k)
        draw_material(fr, "PLASTIC", 0 + k * 9, 52, seed=600 + k)
        draw_material(fr, "HAZARD", 30 + k * 7, 74, seed=700 + k)
        frames.append((False, True, fr))
    S.append(("three_objects_three_rows", frames))

    frames = []
    for k in range(14):
        fr = new_frame()
        # two objects in the same row, close together (association competition) + an extra one entering late
        draw_material(fr, "PLASTIC", 12 + k * 9, 45, seed=800 + k)
        draw_material(fr, "METAL", 40 + k * 9, 48, seed=900 + k)
        if k >= 6:
            draw_material(fr, "HAZARD", 6 + (k - 6) * 10, 70, seed=1000 + k)
        frames.append((False, True, fr))
    S.append(("crowded_row_association", frames))

    # --- touching / overlapping objects (blob merging) ---
    frames = []
    for k in range(8):
        fr = new_frame()
        draw_material(fr, "PLASTIC", 30 + k * 10, 50, seed=1100 + k)
        draw_material(fr, "METAL", 44 + k * 10, 55, seed=1200 + k)
        frames.append((False, True, fr))
    S.append(("overlapping_objects", frames))

    # --- objects first seen past the gate (catch-up window is [98, 140]) ---
    for name, x in (("first_seen_x108_catchup", 108), ("first_seen_x118_catchup", 118),
                    ("first_seen_x139_edge_of_window", 139), ("first_seen_x141_past_window", 141),
                    ("first_seen_x150_past_window", 150), ("first_seen_x99_just_past_gate", 99),
                    ("first_seen_x97_just_before_gate", 97)):
        frames = []
        for k in range(4):
            fr = new_frame()
            draw_material(fr, "HAZARD", x + k * 3 if k else x, 50, seed=1300 + x + k, size=(12, 12))
            frames.append((False, True, fr))
        S.append((name, frames))

    # large jump (dx >= 65 -> new track, tracker cannot associate), backwards jump, object disappears and returns
    frames = []
    for x in (30, 100, 170 - 20):
        fr = new_frame()
        draw_material(fr, "METAL", x, 50, seed=1400 + x)
        frames.append((False, True, fr))
    frames.append((False, True, new_frame()))
    for x in (60, 80, 120):
        fr = new_frame()
        draw_material(fr, "PLASTIC", x, 40, seed=1500 + x)
        frames.append((False, True, fr))
    frames.append((False, True, new_frame()))
    for x in (130, 110):  # moves backwards
        fr = new_frame()
        draw_material(fr, "HAZARD", x, 40, seed=1600 + x)
        frames.append((False, True, fr))
    S.append(("jumps_disappear_backwards", frames))

    # centroid exactly on / next to the gate line (cx is an even number: 2 * mean cell)
    frames = []
    for x in (86, 92, 96, 98, 100, 104):
        fr = new_frame()
        draw_material(fr, "PLASTIC", x, 50, seed=1700 + x, size=(10, 10))
        frames.append((False, True, fr))
    S.append(("centroid_on_gate_line", frames))

    # --- vertical bounds of the belt band y in [15, 85] ---
    frames = []
    for y in (12, 16, 20, 80, 84, 88):
        fr = new_frame()
        draw_material(fr, "PLASTIC", 50, y, seed=1800 + y, size=(14, 10))
        draw_material(fr, "METAL", 100, 100 - y, seed=1850 + y, size=(14, 10))
        frames.append((False, True, fr))
    S.append(("belt_band_vertical_edges", frames))

    # --- colours near the thresholds (uniform swatches, 5 per frame) ---
    # METAL/PLASTIC: mean saturation vs 0.26 (max=200, min=150..146 -> sat .25 .255 .26 .265 .27)
    mins = [150, 149, 148, 147, 146]
    sat_frames = [(False, True, sweep_frame([(200, (200 + m) // 2 + 3, m) for m in mins], pitch=30))]
    sat_frames.append((False, True, sweep_frame([(120, 120 - 32 + d, 120 - 32) for d in range(5)], pitch=30)))  # sat ~.267
    S.append(("thresh_saturation_026", sat_frames))

    # HAZARD rule: r > 1.25 g and r > 1.4 b
    haz = []
    haz.append((False, True, sweep_frame([(200, g, 40) for g in (157, 158, 159, 160, 161)], pitch=30)))
    haz.append((False, True, sweep_frame([(200, 90, b) for b in (141, 142, 143, 144, 145)], pitch=30)))
    haz.append((False, True, sweep_frame([(250, 200, 100), (250, 199, 100), (250, 201, 100), (250, 200, 178), (250, 200, 179)], pitch=30)))
    S.append(("thresh_hazard_ratios", haz))

    # foreground threshold: max > 68 (grey) or (sat > .28 and max > 44)
    fg = []
    fg.append((False, True, sweep_frame([(v, v, v) for v in (66, 67, 68, 69, 70)], pitch=30)))
    fg.append((False, True, sweep_frame([(44, 31, 31), (45, 31, 31), (45, 32, 32), (46, 33, 32), (44, 30, 30)], pitch=30)))
    fg.append((False, True, sweep_frame([(60, 43, 43), (60, 44, 44), (60, 45, 45), (68, 49, 49), (68, 50, 50)], pitch=30)))
    S.append(("thresh_foreground", fg))

    # spec ratio threshold 0.16 (pixels with max > 170 and sat < .22 among sampled pixels) on a coloured body
    spec_frames = []
    for q in (0.10, 0.14, 0.16, 0.17, 0.20, 0.30):
        rng = random.Random(int(q * 1000))

        def body(x, y, rng=rng, q=q):
            if rng.random() < q:
                return (200, 200, 205)
            return (60, 170, 110)
        fr = new_frame()
        rect(fr, 40, 40, 30, 20, body)
        rect(fr, 100, 40, 30, 20, lambda x, y: body(x, y))
        spec_frames.append((False, True, fr))
    S.append(("thresh_spec_ratio", spec_frames))

    # mixed blobs: fraction of coloured cells decides mean saturation around .26
    mixed = []
    for p in (0.2, 0.28, 0.33, 0.36, 0.45):
        rng = random.Random(int(p * 100))
        fr = new_frame()
        for cy in range(18, 28):
            for cx in range(18, 30):
                col = (40, 190, 110) if rng.random() < p else (150, 152, 158)
                rect(fr, cx * 2, cy * 2, 2, 2, col)
        mixed.append((False, True, fr))
    S.append(("thresh_mixed_saturation", mixed))

    # --- noise ---
    for amp in (6, 14, 30, 45):
        rng = random.Random(4000 + amp)
        frames = []
        for k in range(10):
            fr = new_frame()
            draw_material(fr, "PLASTIC", 20 + k * 11, 40, seed=2000 + k)
            draw_material(fr, "METAL", 15 + k * 12, 62, seed=2100 + k)
            add_noise(fr, rng, amp)
            frames.append((False, True, fr))
        S.append(("noise_amp_%d" % amp, frames))

    for amp in (30, 45):
        rng = random.Random(4100 + amp)
        frames = []
        for k in range(10):
            fr = new_frame()
            draw_material(fr, "PLASTIC", 20 + k * 11, 40, seed=2200 + k)
            draw_material(fr, "METAL", 15 + k * 12, 62, seed=2300 + k)
            draw_material(fr, "HAZARD", 5 + k * 13, 80, seed=2400 + k)
            add_noise(fr, rng, amp, only_bright=True)
            frames.append((False, True, fr))
        S.append(("noise_on_objects_only_amp_%d" % amp, frames))

    # --- live camera mode (blobs only; gate off) ---
    live_bg = (92, 90, 95)
    live = []
    for k in range(6):
        fr = new_frame(bg=live_bg)
        rect(fr, 30 + k * 4, 30, 24, 20, jitter((200, 60, 50), 10 + k, 4))    # chromatic
        ellipse(fr, 100, 60, 14, 10, jitter((235, 236, 240), 20 + k, 3))        # bright neutral (edges + contrast)
        rect(fr, 120, 20, 20, 14, jitter((40, 40, 44), 30 + k, 3))              # dark on mid-gray (edges + contrast)
        live.append((True, False, fr))
    S.append(("live_mixed_objects", live))

    live_noise = []
    rng = random.Random(77)
    for k in range(6):
        fr = new_frame(bg=live_bg)
        rect(fr, 40, 30, 30, 24, jitter((60, 180, 120), 40 + k, 3))
        rect(fr, 100, 50, 24, 20, metal_texture(50 + k))
        add_noise(fr, rng, 12)
        live_noise.append((True, False, fr))
    S.append(("live_noise", live_noise))

    # live: brightness step vs border-estimated background around the 34-level contrast threshold
    for bg in (100, 120):
        frames = []
        for d in (30, 33, 34, 35, 36, 38):
            fr = new_frame(bg=(bg, bg, bg))
            rect(fr, 40, 30, 36, 30, (bg + d, bg + d, bg + d))
            rect(fr, 100, 50, 36, 30, (bg - d, bg - d, bg - d))
            frames.append((True, False, fr))
        S.append(("live_gray_contrast_bg%d" % bg, frames))

    # live: gradient background and objects, border rows differing from the interior
    grad = []
    for k in range(4):
        fr = new_frame()
        for y in range(H):
            for x in range(W):
                v = 70 + x // 4 + (y * 30) // H
                put(fr, x, y, (v, v, v + 3))
        draw_material(fr, "HAZARD", 60 + k * 15, 45, seed=3000 + k, size=(20, 16))
        draw_material(fr, "METAL", 110, 60, seed=3100 + k, size=(20, 16))
        grad.append((True, False, fr))
    S.append(("live_gradient_background", grad))

    # live: more than 6 objects (JS reports only the first 6, C VISION event too)
    many_live = []
    fr = new_frame(bg=live_bg)
    for i in range(8):
        draw_material(fr, ("PLASTIC", "HAZARD")[i % 2], 22 + i * 17, 45 + (i % 3) * 10, seed=3200 + i, size=(12, 12))
    many_live.append((True, False, fr))
    S.append(("live_eight_objects", many_live))

    # non-live: more than 6 objects (C VISION event is capped at 6 but we read all blobs)
    many = []
    fr = new_frame()
    for i in range(10):
        draw_material(fr, ("PLASTIC", "HAZARD", "METAL")[i % 3], 12 + i * 15, 25 + (i % 4) * 15, seed=3300 + i, size=(10, 10))
    many.append((False, True, fr))
    S.append(("ten_objects_one_frame", many))

    # --- seeded random fuzz: random colours and luminance steps, hunting float-vs-double edge cases ---
    for live in (False, True):
        rng = random.Random(9000 + int(live))
        frames = []
        for k in range(60):
            bg = (rng.randint(20, 40),) * 3 if not live else (rng.choice((60, 90, 100, 128, 150)),) * 3
            fr = new_frame(bg=bg if live else BELT)
            for _ in range(rng.randint(1, 4)):
                col = (rng.randint(30, 255), rng.randint(30, 255), rng.randint(30, 255))
                if rng.random() < 0.4:
                    g = rng.randint(40, 250)
                    col = (g, g, g)
                if live and rng.random() < 0.5:
                    g = bg[0] + rng.choice((-40, -36, -35, -34, -33, -32, 32, 33, 34, 35, 36, 40))
                    col = (g, g, g)
                rect(fr, rng.randint(12, 130), rng.randint(18, 70), rng.randint(8, 26), rng.randint(8, 22), col)
            frames.append((live, not live, fr))
        S.append(("fuzz_%s" % ("live" if live else "belt"), frames))

    return S


def overflow_scene():
    """More blobs than vision.c can hold (MAX_BLOBS = 64) and more tracks than MAX_TRACKS = 32."""
    fr = new_frame()
    n = 0
    for gy in range(18, 82, 8):
        for gx in range(6, 156, 8):
            rect(fr, gx, gy, 6, 6, (40, 190, 110))
            n += 1
    return n, [(False, True, fr)]
