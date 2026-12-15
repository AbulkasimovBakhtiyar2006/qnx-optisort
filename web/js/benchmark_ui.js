/**
 * QNX // OPTISORT XR — Orchestrator & Actuator Deadline Monitor
 *
 * Timing statistics are shown only for our own actuator thread running on the
 * QNX 8.0 target. The optional host dev build keeps the conveyor moving while
 * QEMU is down; its events are logged but never timed or compared.
 */

import { CVPipeline } from "./cv_pipeline.js";
import { FactoryXR } from "./factory_xr.js";
import { DeadlineCharts } from "./deadline_charts.js";
import { wasteIcon } from "./icons.js";

const cvOutCanvas = document.getElementById("cv-output-canvas");
const rawWorkCanvas = document.getElementById("overhead-raw-canvas");
const scopeCanvas = document.getElementById("jitter-scope-canvas");
const scopeCtx = scopeCanvas.getContext("2d");
const webcamVideo = document.getElementById("webcam-video");

const PERFETTO_ORIGIN = "https://ui.perfetto.dev";
const FRAME_W = 160;
const FRAME_H = 100;

// Raw frames for the on-target QNX vision (pixels only, exactly what the browser CV sees)
const frameCanvas = document.createElement("canvas");
frameCanvas.width = FRAME_W;
frameCanvas.height = FRAME_H;
const frameCtx = frameCanvas.getContext("2d", { willReadFrequently: true });
let frameInFlight = false;

const state = {
  visionMode: "BROWSER", // "QNX": frames are classified, scheduled and fired on the QNX target
  frameSeq: 0,
  frameSnapshots: new Map(), // frame seq -> belt item positions at capture time
  clock: { samples: [], offsetMs: null, target: null },
  qnxVision: null,
  qnxBlobs: [],
  qnxBlobsTs: 0,
  lastTraceUrl: null,
  activeMode: "HOST_DEV",
  stressThreads: 4,
  liveWebcamMode: false,
  paused: false,
  qnxConnected: false,
  posixConnected: false,
  activeBanner: "INITIALIZING...",

  bench: {
    QNX8: { samples: [], hits: 0, total: 0, maxUs: 0 },
  },
  scopeTrace: [],
};

const cv = new CVPipeline(cvOutCanvas, rawWorkCanvas);

const factory = new FactoryXR(
  document.getElementById("xr-viewport"),
  cvOutCanvas,
  scopeCanvas,
  {
    onVRButton: (action) => {
      if (action === "RESET_STATS") {
        resetAllStats();
      } else if (action === "CYCLE_SPEED") {
        const cur = Number(document.getElementById("slider-belt-speed").value);
        const next = cur < 20 ? 24 : cur < 30 ? 34 : 15;
        const el = document.getElementById("slider-belt-speed");
        el.value = String(next);
        el.dispatchEvent(new Event("input"));
      } else if (action === "CYCLE_STRESS") {
        const next = state.stressThreads === 0 ? 4 : state.stressThreads === 4 ? 12 : 0;
        document.getElementById("slider-stress").value = String(next);
        setStressThreads(next);
      } else if (action === "CYCLE_FILTER") {
        const order = ["RAW_HUD", "SPECULAR_METAL", "SOBEL_CONTOUR", "SPECTRAL_HSV"];
        const idx = (order.indexOf(cv.activeFilter) + 1) % order.length;
        selectFilter(order[idx]);
      }
    },
  }
);

// Deadline charts (ECharts); fall back to the canvas oscilloscope if the CDN did not load.
let deadlineCharts = null;
try {
  if (DeadlineCharts.available()) {
    deadlineCharts = new DeadlineCharts(
      document.getElementById("chart-timeline"),
      document.getElementById("chart-hist")
    );
  }
} catch (_) {
  deadlineCharts = null;
}
if (!deadlineCharts) {
  document.getElementById("deadline-charts").classList.add("hidden");
  document.getElementById("scope-fallback").classList.remove("hidden");
}

async function postCmd(payload) {
  try {
    const r = await fetch("/api/cmd", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return await r.json();
  } catch (_) {
    return null;
  }
}

async function setStressThreads(threads) {
  state.stressThreads = Number(threads) || 0;
  document.getElementById("val-stress").textContent = `${state.stressThreads} ${state.stressThreads === 1 ? "thread" : "threads"}`;
  await postCmd({ action: "SET_STRESS", threads: state.stressThreads });
}

function selectFilter(filterName) {
  cv.setFilter(filterName);
  document.querySelectorAll(".filter-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.filter === filterName);
    b.setAttribute("aria-pressed", String(b.dataset.filter === filterName));
  });
}

function setEmptyLogPlaceholder(boxId) {
  const box = document.getElementById(boxId);
  if (!box) return;
  const div = document.createElement("div");
  div.className = "log-empty";
  div.textContent = boxId === "pulse-log" ? "No valve has opened yet." : "No object has reached the camera yet.";
  box.replaceChildren(div);
}

function prependLog(boxId, el) {
  const box = document.getElementById(boxId);
  if (!box) return;
  const emptyEl = box.querySelector(".log-empty");
  if (emptyEl) emptyEl.remove();
  box.prepend(el);
  while (box.childElementCount > 40) box.removeChild(box.lastElementChild);
}

const MATERIAL_NAMES = { METAL: "Metal", PLASTIC: "Plastic", HAZARD: "Li-ion" };

/** One log line under the Result / Item / Material / Chute / Time header. */
function appendLogRow(boxId, { first, item, material, chute, time, cls = "", title = "" }) {
  const row = document.createElement("div");
  row.className = `log-row ${cls}`;
  row.title = title;
  for (const [i, text] of [first, item, MATERIAL_NAMES[material] || material, chute, time].entries()) {
    const cell = document.createElement("span");
    if (i === 2) {
      cell.className = `material material-${String(material).toLowerCase().replace(/[^a-z]/g, "")}`;
      cell.append(wasteIcon(material));
    }
    cell.append(text);
    row.append(cell);
  }
  prependLog(boxId, row);
}

function appendLogMessage(boxId, text, cls = "") {
  const div = document.createElement("div");
  div.className = `log-message ${cls}`;
  div.textContent = text;
  prependLog(boxId, div);
}

function fmtLateness(us) {
  return us >= 1000 ? `${(us / 1000).toFixed(us < 1e5 ? 2 : 0)} ms` : `${us.toFixed(0)} \u00B5s`;
}

function updateBadges(snap) {
  if (!snap) return;
  state.qnxConnected = Boolean(snap.qnx8_connected);
  state.posixConnected = Boolean(snap.posix_connected);

  const bQnx = document.getElementById("badge-qnx8");
  const tQnx = document.getElementById("badge-qnx8-text");
  if (state.qnxConnected) {
    bQnx.className = "status online";
    tQnx.textContent = "QNX 8.0 :9100 Live";
  } else {
    bQnx.className = "status warn";
    tQnx.textContent = "QNX 8.0 :9100 Standby";
  }

  const bPosix = document.getElementById("badge-posix");
  const tPosix = document.getElementById("badge-posix-text");
  if (state.posixConnected) {
    bPosix.className = "status online";
    tPosix.textContent = "Host dev build :9101";
  } else {
    bPosix.className = "status";
    tPosix.textContent = "Host dev build: off";
  }

  state.activeMode = state.qnxConnected ? "QNX8" : "HOST_DEV";
  const activeOs = state.qnxConnected
    ? (snap.qnx8_status && snap.qnx8_status.os) || "QNX 8.0 Microkernel"
    : state.posixConnected
    ? "Host dev build (not QNX): UI preview only, not timed"
    : "Waiting for the QNX 8.0 target on :9100";
  document.getElementById("offline-card").classList.toggle("hidden", state.qnxConnected);
  document.getElementById("hero-metric").classList.toggle("offline", !state.qnxConnected);
  document.querySelector(".chute-missed").classList.toggle("dev-mode", !state.qnxConnected);
  document.getElementById("label-missed").textContent = state.qnxConnected
    ? "Reject bin"
    : "Reject (dev)";

  state.activeBanner = activeOs;
  document.getElementById("active-os-banner").textContent = activeOs;

  const st = state.qnxConnected ? snap.qnx8_status : state.posixConnected ? snap.posix_status : null;
  if (st && st.hw) renderIo(st);
}

const lastSyncedCounts = { metal: -1, plastic: -1, hazard: -1, missed: -1 };
function syncChuteCountersUI() {
  const c = factory.counts;
  if (c.metal !== lastSyncedCounts.metal) {
    lastSyncedCounts.metal = c.metal;
    document.getElementById("count-metal").textContent = String(c.metal);
  }
  if (c.plastic !== lastSyncedCounts.plastic) {
    lastSyncedCounts.plastic = c.plastic;
    document.getElementById("count-plastic").textContent = String(c.plastic);
  }
  if (c.hazard !== lastSyncedCounts.hazard) {
    lastSyncedCounts.hazard = c.hazard;
    document.getElementById("count-hazard").textContent = String(c.hazard);
  }
  if (c.missed !== lastSyncedCounts.missed) {
    lastSyncedCounts.missed = c.missed;
    document.getElementById("count-missed").textContent = String(c.missed);
  }
}

function updateBenchmarkStatsUI() {
  const q = state.bench.QNX8;
  const windowMs = factory.getDeadlineWindowMs();
  document.getElementById("stat-qnx-window").textContent = `\u00B1${windowMs.toFixed(1)} ms`;

  const verdict = document.getElementById("stat-qnx-ontime");
  const median = document.getElementById("stat-qnx-median");
  const worst = document.getElementById("stat-qnx-max");
  if (q.total === 0) {
    verdict.textContent = median.textContent = worst.textContent = "\u2013";
  } else {
    const of = document.createElement("span");
    of.className = "of";
    of.textContent = ` of ${q.total}`;
    verdict.replaceChildren(String(q.hits), of);
    const sorted = [...q.samples].sort((a, b) => a - b);
    median.textContent = fmtLateness(sorted[Math.floor((sorted.length - 1) / 2)]);
    worst.textContent = fmtLateness(q.maxUs);
  }
  worst.classList.toggle("late", q.hits < q.total);

  syncChuteCountersUI();
}

// Hang each chute count under its hopper in the 3D view. When the view is narrow or orbited so
// far that the counts would collide or leave the stage, show them as a plain row instead.
const chutesEl = document.getElementById("chutes");
const chuteEls = [...chutesEl.querySelectorAll(".chute")];
for (const [i, name] of ["metal", "plastic", "hazard", "reject"].entries()) chuteEls[i].prepend(wasteIcon(name));
const CHUTE_LABEL_W = 88;
const CHUTE_LABEL_H = 62;
function placeChuteCounts() {
  const view = factory.container;
  const w = view.clientWidth;
  const h = view.clientHeight;
  const pts = chuteEls.map((el) => factory.hopperAnchor(Number(el.dataset.chute), w, h));
  const xs = pts.map((p) => p.x).sort((a, b) => a - b);
  const fits =
    w >= 640 &&
    !factory.renderer.xr.isPresenting &&
    pts.every((p) => p.x > CHUTE_LABEL_W / 2 && p.x < w - CHUTE_LABEL_W / 2 && p.y > 60 && p.y < h - CHUTE_LABEL_H) &&
    xs.every((x, i) => i === 0 || x - xs[i - 1] >= CHUTE_LABEL_W + 4);
  chutesEl.classList.toggle("anchored", fits);
  chuteEls.forEach((el, i) => {
    el.style.transform = fits
      ? `translate(${(view.offsetLeft + pts[i].x - CHUTE_LABEL_W / 2).toFixed(1)}px, ${(view.offsetTop + pts[i].y + 8).toFixed(1)}px)`
      : "";
  });
}

function drawJitterOscilloscope() {
  if (deadlineCharts) deadlineCharts.setDeadlineMs(factory.getDeadlineWindowMs());
  // Same chart as the page, painted on a canvas for the headset wall (and for the page itself if
  // ECharts could not load).
  const W = 1072;
  const H = 396;
  const left = 92;
  const right = W - 8;
  const top = 12;
  const bottom = H - 12;
  const windowMs = factory.getDeadlineWindowMs();
  const pts = state.scopeTrace;
  const worst = pts.reduce((m, p) => Math.max(m, p.absJitterUs / 1000), 0);
  const maxMs = Math.ceil(Math.min(Math.max(windowMs * 1.25, worst * 1.08), windowMs * 3) / 2) * 2;
  const y = (ms) => bottom - (Math.min(ms, maxMs) / maxMs) * (bottom - top);

  scopeCtx.fillStyle = "#f5f8f8";
  scopeCtx.fillRect(0, 0, W, H);
  scopeCtx.font = "500 40px Barlow, sans-serif";
  scopeCtx.textAlign = "right";
  scopeCtx.textBaseline = "middle";

  const slot = (right - left) / 58;
  pts.forEach((p, i) => {
    scopeCtx.fillStyle = p.hit ? "#7d929b" : "#c3161c";
    const yy = y(p.absJitterUs / 1000);
    scopeCtx.fillRect(left + i * slot + 2, yy, slot - 4, bottom - yy);
  });
  scopeCtx.fillStyle = "#9fb0b6";
  scopeCtx.fillRect(left, bottom, right - left, 2);
  scopeCtx.fillStyle = "#14252c";
  scopeCtx.fillRect(left, y(windowMs) - 2, right - left, 4);
  scopeCtx.font = "600 40px Barlow, sans-serif";
  scopeCtx.fillText(windowMs.toFixed(1), left - 12, y(windowMs));
}

function connectEventStream() {
  const es = new EventSource("/api/events");
  es.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.event === "BRIDGE_SNAPSHOT") {
        updateBadges(msg);
        if (msg.trace) renderTrace(msg.trace);
      } else if (msg.event === "VISION") {
        handleQnxVision(msg);
      } else if (msg.event === "SORT_SCHEDULED") {
        handleQnxSort(msg);
      } else if (msg.event === "SYNC") {
        handleSync(msg);
      } else if (msg.event === "TELEMETRY") {
        if (isPrimaryTarget(msg.target)) renderIo(msg);
      } else if (msg.event === "SENSOR_TRIGGER") {
        appendLogMessage(
          "pulse-log",
          `Presence sensor: ${MATERIAL_NAMES[msg.material] || msg.material || "no object seen"}${msg.scheduled ? `, chute ${msg.nozzle}` : ""}`
        );
      } else if (msg.event === "TRACE_STATUS") {
        renderTrace(msg);
      } else if (msg.event === "STATUS" || msg.event === "LINK_STATE") {
        if (msg.event === "STATUS" && isPrimaryTarget(msg.target)) renderIo(msg);
        if (msg.event === "LINK_STATE") state.clock = { samples: [], offsetMs: null, target: null };
        fetch("/api/status")
          .then((r) => r.json())
          .then(updateBadges)
          .catch(() => {});
      } else if (msg.event === "FIRE_NOZZLE") {
        const isQnx = msg.target === "QNX8";
        const absJ = Number(msg.abs_jitter_us) || 0;
        const outcome = factory.handleNozzleFire(msg);

        if (!isQnx) {
          // Host dev build: keep the conveyor moving, but never time or compare it.
          appendLogRow("pulse-log", {
            first: "Dev build",
            item: `#${msg.item_id}`,
            material: msg.material,
            chute: outcome.hit ? String(msg.nozzle) : "reject",
            time: "not timed",
            cls: "is-untimed",
          });
          syncChuteCountersUI();
          return;
        }

        state.activeBanner = msg.os || state.activeBanner;
        document.getElementById("active-os-banner").textContent = state.activeBanner;

        // "On time" is judged only by our actuator thread's measured timing on QNX:
        // |actual - scheduled| must stay inside the belt's deadline window.
        // (The 3D twin's own animation can drop frames; it never decides this.)
        const windowUs = factory.getDeadlineWindowMs() * 1000.0;
        // abs_jitter_us includes the full lateness of a decision that arrived after its target
        // (late_decision), so a shot that was ordered 1.36 s too late is counted as LATE here.
        const lateDecision = msg.late_decision === true;
        const onTime = absJ <= windowUs;
        const modeKey = "QNX8";
        const bucket = state.bench[modeKey];
        bucket.samples.push(absJ);
        if (bucket.samples.length > 200) bucket.samples.shift();
        bucket.total++;
        if (onTime) bucket.hits++;
        if (absJ > bucket.maxUs) bucket.maxUs = absJ;

        state.scopeTrace.push({ mode: modeKey, absJitterUs: Math.max(12, absJ), hit: onTime });
        if (deadlineCharts) {
          deadlineCharts.add({
            ms: absJ / 1000,
            hit: onTime,
            material: msg.material,
            nozzle: msg.nozzle,
            origin: msg.origin,
            itemId: msg.item_id,
          });
        }
        if (state.scopeTrace.length > 58) state.scopeTrace.shift();

        const origin =
          msg.origin === "QNX_VISION" ? "QNX vision" : msg.origin === "GPIO_SENSOR" ? "the presence sensor" : "the browser";
        appendLogRow("pulse-log", {
          first: onTime ? "On time" : lateDecision ? "Decided late" : "Late",
          item: `#${msg.item_id}`,
          material: msg.material,
          chute: String(msg.nozzle),
          time: fmtLateness(absJ),
          cls: onTime ? "" : "is-late",
          title:
            `Decided by ${origin}.` +
            (lateDecision ? " The decision arrived after the valve should have opened." : "") +
            (msg.gpio ? ` GPIO call took ${Number(msg.gpio_us).toFixed(0)} \u00B5s.` : ""),
        });

        updateBenchmarkStatsUI();
        drawJitterOscilloscope();
      }
    } catch (_) {}
  };
}

async function resetAllStats() {
  state.bench.QNX8 = { samples: [], hits: 0, total: 0, maxUs: 0 };
  state.scopeTrace = [];
  if (deadlineCharts) deadlineCharts.reset();
  factory.resetCounts();
  setEmptyLogPlaceholder("pulse-log");
  setEmptyLogPlaceholder("cv-detection-log");
  await postCmd({ action: "RESET_STATS" });
  updateBenchmarkStatsUI();
  drawJitterOscilloscope();
}

async function toggleLiveCamera() {
  const btn = document.getElementById("btn-toggle-webcam");
  const pill = document.getElementById("cv-source-pill");

  if (state.liveWebcamMode) {
    state.liveWebcamMode = false;
    if (webcamVideo.srcObject) {
      webcamVideo.srcObject.getTracks().forEach((t) => t.stop());
      webcamVideo.srcObject = null;
    }
    btn.classList.remove("active");
    btn.textContent = "Webcam: Off";
    pill.textContent = "Overhead camera, pixels only";
    return;
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    alert("Camera requires HTTPS on LAN! Open https://<MAC_IP>:8443");
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 640 }, height: { ideal: 400 } },
      audio: false,
    });
    webcamVideo.srcObject = stream;
    await webcamVideo.play();
    state.liveWebcamMode = true;
    btn.classList.add("active");
    btn.textContent = "Webcam: Live";
    pill.textContent = "Webcam, classified from pixels";
  } catch (err) {
    alert("Camera error: " + err.message);
  }
}

document.getElementById("btn-reset-stats").addEventListener("click", resetAllStats);
document.getElementById("btn-pause").addEventListener("click", (e) => {
  state.paused = !state.paused;
  e.currentTarget.textContent = state.paused ? "Start belt" : "Pause belt";
});
document.getElementById("btn-toggle-webcam").addEventListener("click", toggleLiveCamera);
document.getElementById("btn-enter-vr").addEventListener("click", () => factory.enterVRSession());

document.querySelectorAll(".filter-btn").forEach((btn) => {
  btn.addEventListener("click", () => selectFilter(btn.dataset.filter));
});

document.getElementById("slider-noise").addEventListener("input", (e) => {
  cv.setNoise(e.target.value);
  document.getElementById("val-noise").textContent = `${e.target.value}%`;
});

document.getElementById("slider-exposure").addEventListener("input", (e) => {
  cv.setExposure(e.target.value);
  document.getElementById("val-exposure").textContent = `${e.target.value}%`;
});

document.getElementById("slider-stress").addEventListener("input", (e) => {
  setStressThreads(e.target.value);
});

document.getElementById("slider-belt-speed").addEventListener("input", (e) => {
  const spd = Number(e.target.value) / 10.0;
  factory.setBeltSpeed(spd);
  postCmd({ action: "SET_BELT", speed_mm_s: Math.round(spd * 1000) });
  document.getElementById("val-belt-speed").textContent = `${spd.toFixed(1)} m/s`;
  drawJitterOscilloscope();
  updateBenchmarkStatsUI();
});

// Periodic 200ms UI counter sync so missed items reaching reject hopper update immediately
setInterval(syncChuteCountersUI, 200);

const fpsLabelEl = document.getElementById("cv-fps-label");
let renderFrameCount = 0;
let lastFpsSampleTs = performance.now();
let lastCvProcessTs = 0;

factory.renderer.setAnimationLoop(() => {
  const now = performance.now();
  if (state.paused) factory.renderOnly();
  else factory.stepSimulation();

  renderFrameCount++;
  if (now - lastFpsSampleTs >= 500) {
    const renderFps = Math.round((renderFrameCount * 1000) / (now - lastFpsSampleTs));
    fpsLabelEl.textContent = `${renderFps} FPS`;
    renderFrameCount = 0;
    lastFpsSampleTs = now;
  }

  // Throttle pixel-only CV readback & segmentation to every 75ms (~13.3 Hz) for locked 60 FPS WebGL
  if (!state.paused && now - lastCvProcessTs >= 75) {
    lastCvProcessTs = now;
    const srcDrawable = state.liveWebcamMode
      ? webcamVideo
      : factory.captureOverheadSensorCanvas();

    if (state.visionMode === "QNX") sendFrameToQnx(srcDrawable);

    const res = cv.processFrame(srcDrawable, state.liveWebcamMode);
    if (state.visionMode === "QNX") drawQnxOverlay();

    for (const trig of state.visionMode === "BROWSER" ? res.newlyTriggered : []) {
      const jobCmd = factory.computeScheduleFromOpticalTrigger(trig);
      postCmd({ action: "SCHEDULE_SORT", ...jobCmd });

      appendLogRow("cv-detection-log", {
        first: "Browser",
        item: `#${trig.trackId}`,
        material: trig.material,
        chute: String(trig.nozzle),
        time: `${(jobCmd.delay_us / 1000).toFixed(0)} ms`,
        title: `Saturation ${trig.meanSat.toFixed(2)}, highlight ratio ${trig.specRatio.toFixed(2)}`,
      });
    }
  }

  placeChuteCounts();

  // Keep the headset wall live while the belt is paused too (throttled to 5 Hz inside)
  const q = state.bench.QNX8;
  factory.updateVRWallOverlay({
    online: state.qnxConnected,
    hits: q.hits,
    total: q.total,
    worst: q.total ? fmtLateness(q.maxUs) : "",
    window: `\u00B1${factory.getDeadlineWindowMs().toFixed(1)} ms`,
    belt: `${factory.beltSpeed.toFixed(1)} m/s`,
    stress: `${state.stressThreads} ${state.stressThreads === 1 ? "thread" : "threads"}`,
    vision: state.visionMode,
    counts: factory.counts,
  });
});

// ---------------------------------------------------------------------------
// On-target QNX vision: stream frames, sync clocks, link QNX decisions to belt items
// ---------------------------------------------------------------------------
function isPrimaryTarget(target) {
  return state.qnxConnected ? target === "QNX8" : target === "HOST_DEV";
}

function sendFrameToQnx(src) {
  if (frameInFlight) return; // never queue frames: the latest one wins
  const tCapture = performance.now();
  try {
    frameCtx.drawImage(src, 0, 0, FRAME_W, FRAME_H);
  } catch (_) {
    return;
  }
  const pixels = frameCtx.getImageData(0, 0, FRAME_W, FRAME_H).data;
  const seq = ++state.frameSeq;
  if (!state.liveWebcamMode) {
    state.frameSnapshots.set(seq, factory.snapshotBeltItems());
    if (state.frameSnapshots.size > 60) {
      state.frameSnapshots.delete(state.frameSnapshots.keys().next().value);
    }
  }
  // Capture time on the QNX clock, so QNX schedules the valve against when the pixels were taken
  const tsNs =
    state.clock.offsetMs !== null && state.clock.target === "QNX8"
      ? Math.round((tCapture + state.clock.offsetMs) * 1e6)
      : 0;
  frameInFlight = true;
  fetch("/api/frame", {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Frame-W": String(FRAME_W),
      "X-Frame-H": String(FRAME_H),
      "X-Frame-Fmt": "RGBA",
      "X-Frame-Seq": String(seq),
      "X-Frame-Ts-Ns": String(tsNs),
      "X-Frame-Live": state.liveWebcamMode ? "1" : "0",
      "X-Frame-Gate": "1",
    },
    body: pixels,
  })
    .catch(() => {})
    .finally(() => {
      frameInFlight = false;
    });
}

function requestClockSync() {
  if (!state.qnxConnected && !state.posixConnected) return;
  postCmd({ action: "SYNC", t_client: performance.now() });
}

function handleSync(msg) {
  const t1 = performance.now();
  const t0 = Number(msg.t_client);
  const rtt = t1 - t0;
  if (!(rtt >= 0 && rtt < 1000)) return;
  if (state.clock.target !== msg.target) state.clock = { samples: [], offsetMs: null, target: msg.target };
  // NTP-style: QNX read its clock about half-way through the round trip; keep the tightest sample
  state.clock.samples.push({ rtt, offset: Number(msg.t_qnx_ns) / 1e6 - (t0 + rtt / 2) });
  if (state.clock.samples.length > 12) state.clock.samples.shift();
  const best = state.clock.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
  state.clock.offsetMs = best.offset;
}

function handleQnxVision(msg) {
  if (!isPrimaryTarget(msg.target)) return;
  state.qnxVision = msg;
  state.qnxBlobs = msg.blobs || [];
  state.qnxBlobsTs = performance.now();
  if (state.visionMode === "QNX") {
    const pill = document.getElementById("cv-source-pill");
    pill.textContent = `Classified on QNX (${msg.classifier}) at ${Number(msg.fps).toFixed(0)} fps, ${Number(msg.proc_us).toFixed(0)} \u00B5s per frame`;
  }
}

function handleQnxSort(msg) {
  if (!isPrimaryTarget(msg.target)) return;
  const snap = state.frameSnapshots.get(msg.frame);
  const linked = snap ? factory.associateRemoteSort(msg.item_id, snap, msg.measured_x_m, msg.nozzle) : false;
  appendLogRow("cv-detection-log", {
    first: "QNX",
    item: `#${msg.track_id}`,
    material: msg.material,
    chute: String(msg.nozzle),
    time: `${(msg.travel_us / 1000).toFixed(0)} ms`,
    title:
      `Decided ${Number(msg.latency_us).toFixed(0)} \u00B5s after capture.` +
      (state.liveWebcamMode || linked ? "" : " No matching object on the belt."),
  });
}

function drawQnxOverlay() {
  if (performance.now() - state.qnxBlobsTs > 400) return;
  const ctx = cvOutCanvas.getContext("2d");
  const sx = cvOutCanvas.width / FRAME_W;
  const sy = cvOutCanvas.height / FRAME_H;
  ctx.save();
  ctx.setLineDash([4, 3]);
  ctx.lineWidth = 1.4;
  ctx.font = "600 12px Barlow, sans-serif";
  for (const b of state.qnxBlobs) {
    const x = b.x0 * sx - 3;
    const y = b.y0 * sy - 3;
    const w = (b.x1 - b.x0) * sx + 6;
    const h = (b.y1 - b.y0) * sy + 6;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    ctx.strokeRect(x, y, w, h);
    const label = `QNX: ${MATERIAL_NAMES[b.material] || b.material}`;
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = "rgba(8, 10, 14, 0.9)";
    ctx.fillRect(x, y + h + 1, tw + 8, 16);
    ctx.fillStyle = "#f4f4f5";
    ctx.fillText(label, x + 4, y + h + 13);
  }
  ctx.restore();
}

function setVisionMode(mode) {
  state.visionMode = mode;
  const bB = document.getElementById("btn-vision-browser");
  const bQ = document.getElementById("btn-vision-qnx");
  for (const [btn, on] of [[bB, mode === "BROWSER"], [bQ, mode === "QNX"]]) {
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
  }
  document.getElementById("cv-source-pill").textContent =
    mode === "QNX" ? "Sending frames to QNX 8.0" : state.liveWebcamMode ? "Webcam, classified from pixels" : "Overhead camera, pixels only";
  postCmd({ action: "SET_VISION_MODE", mode });
  requestClockSync();
}

// ---------------------------------------------------------------------------
// QNX target I/O card (GPIO valves, servo, PIR / HC-SR04, /dev/thermal, camera)
// ---------------------------------------------------------------------------
function setKv(id, text, cls) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  el.className = cls || "";
}

function renderIo(msg) {
  const hw = msg.hw || {};
  const vis = msg.vision || {};
  const caps = msg.caps || null;
  const tag = document.getElementById("io-gpio-tag");
  tag.textContent = hw.gpio ? "GPIO: online" : "GPIO: offline";
  tag.className = hw.gpio ? "note ok" : "note";
  const pins = (hw.valves || []).map((p, i) => (p >= 0 ? `${i + 1} on GPIO${p}` : `${i + 1} unassigned`)).join(", ");
  setKv("io-valves", hw.gpio ? `${pins}; ${hw.valve_ms} ms pulse, ${hw.valve_opens} openings` : "not wired", hw.gpio ? "ok" : "muted");
  setKv("io-servo", hw.servo >= 0 ? `GPIO${hw.servo} PWM 50 Hz` : "off", hw.gpio && hw.servo >= 0 ? "ok" : "muted");
  setKv("io-presence", hw.presence >= 0 ? `GPIO${hw.presence}, ${hw.presence_count} edges` : "off", hw.gpio && hw.presence >= 0 ? "ok" : "muted");
  setKv("io-distance", hw.distance_cm === null || hw.distance_cm === undefined ? "no echo" : `${Number(hw.distance_cm).toFixed(1)} cm`, hw.distance_cm != null ? "ok" : "muted");
  setKv("io-thermal", hw.thermal_c === null || hw.thermal_c === undefined ? "no /dev/thermal" : `${Number(hw.thermal_c).toFixed(1)} \u00B0C`, hw.thermal_c != null ? "ok" : "muted");
  if (msg.camera !== undefined) {
    setKv("io-camera", caps && caps.camapi ? msg.camera : "camapi not built", caps && caps.camapi ? "ok" : "muted");
  }
  if (vis.frames !== undefined) {
    setKv(
      "io-vision",
      vis.frames > 0
        ? `${Number(vis.fps).toFixed(0)} fps, ${Number(vis.proc_us).toFixed(0)} \u00B5s per frame, ${vis.triggers} sorts`
        : "waiting for frames",
      vis.frames > 0 ? "ok" : "muted"
    );
  }
}

// ---------------------------------------------------------------------------
// Kernel trace (tracelogger -> traceprinter -> Perfetto)
// ---------------------------------------------------------------------------
function renderTrace(t) {
  const tag = document.getElementById("trace-state");
  const btn = document.getElementById("btn-trace");
  const openBtn = document.getElementById("btn-trace-open");
  const dl = document.getElementById("trace-download");
  if (!t || !t.state) return;
  btn.disabled = t.state === "running";
  if (t.state === "running") {
    tag.textContent = "capturing\u2026";
    tag.className = "note busy";
  } else if (t.state === "error") {
    tag.textContent = "failed";
    tag.className = "note err";
    appendLogMessage("pulse-log", `Kernel trace failed. ${(t.log || []).slice(-1)[0] || ""}`, "is-late");
  } else if (t.state === "done") {
    tag.textContent = "ready";
    tag.className = "note ok";
    const s = t.summary || {};
    const lat = s.actuator_ready_to_running_us;
    setKv("trace-wakeups", `${s.actuator_wakeups ?? 0} in ${Number(s.duration_ms || 0).toFixed(0)} ms`);
    setKv("trace-lat-med", lat ? `${lat.median.toFixed(1)} \u00B5s` : "\u2013", lat ? "ok" : "muted");
    setKv("trace-lat-max", lat ? `${lat.max.toFixed(1)} \u00B5s` : "\u2013", lat ? "ok" : "muted");
    setKv("trace-preempt", String(s.actuator_preempted_our_stress_threads ?? 0));
    state.lastTraceUrl = t.url;
    openBtn.disabled = !t.url;
    dl.href = t.url || "#";
    dl.classList.toggle("hidden", !t.url);
  }
}

async function openTraceInPerfetto() {
  if (!state.lastTraceUrl) return;
  const win = window.open(PERFETTO_ORIGIN);
  if (!win) return;
  const buf = await (await fetch(state.lastTraceUrl)).arrayBuffer();
  // Perfetto's postMessage protocol: PING until the UI answers PONG, then hand over the buffer.
  const timer = setInterval(() => win.postMessage("PING", PERFETTO_ORIGIN), 50);
  const onMsg = (evt) => {
    if (evt.origin !== PERFETTO_ORIGIN || evt.data !== "PONG") return;
    clearInterval(timer);
    window.removeEventListener("message", onMsg);
    win.postMessage(
      { perfetto: { buffer: buf, title: "OptiSort XR \u00B7 QNX 8.0 kernel trace", fileName: state.lastTraceUrl.split("/").pop() } },
      PERFETTO_ORIGIN
    );
  };
  window.addEventListener("message", onMsg);
  setTimeout(() => clearInterval(timer), 20000);
}

document.getElementById("btn-vision-browser").addEventListener("click", () => setVisionMode("BROWSER"));
document.getElementById("btn-vision-qnx").addEventListener("click", () => setVisionMode("QNX"));
document.getElementById("btn-trace").addEventListener("click", () => postCmd({ action: "CAPTURE_TRACE", seconds: 2 }));
document.getElementById("btn-trace-open").addEventListener("click", openTraceInPerfetto);
setInterval(requestClockSync, 2000);

setEmptyLogPlaceholder("pulse-log");
setEmptyLogPlaceholder("cv-detection-log");
drawJitterOscilloscope();
syncChuteCountersUI();
connectEventStream();
postCmd({ action: "SET_BELT", speed_mm_s: Math.round(Number(document.getElementById("slider-belt-speed").value) * 100) });
setStressThreads(state.stressThreads);
fetch("/api/status")
  .then((r) => r.json())
  .then(updateBadges)
  .catch(() => {});
