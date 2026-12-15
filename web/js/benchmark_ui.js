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
  document.getElementById("val-stress").textContent = `${state.stressThreads} Threads`;
  await postCmd({ action: "SET_STRESS", threads: state.stressThreads });
}

function selectFilter(filterName) {
  cv.setFilter(filterName);
  document.querySelectorAll(".filter-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.filter === filterName);
  });
}

function setEmptyLogPlaceholder(boxId) {
  const box = document.getElementById(boxId);
  if (!box) return;
  box.innerHTML = '<div class="log-empty">Waiting for conveyor triggers...</div>';
}

function appendLog(boxId, htmlLine) {
  const box = document.getElementById(boxId);
  if (!box) return;
  const emptyEl = box.querySelector(".log-empty");
  if (emptyEl) emptyEl.remove();

  const div = document.createElement("div");
  div.className = "log-entry";
  div.innerHTML = htmlLine;
  box.prepend(div);
  while (box.childElementCount > 40) {
    box.removeChild(box.lastElementChild);
  }
}

function updateBadges(snap) {
  if (!snap) return;
  state.qnxConnected = Boolean(snap.qnx8_connected);
  state.posixConnected = Boolean(snap.posix_connected);

  const bQnx = document.getElementById("badge-qnx8");
  const tQnx = document.getElementById("badge-qnx8-text");
  if (state.qnxConnected) {
    bQnx.className = "status-pill online";
    tQnx.textContent = "QNX 8.0 :9100 Live";
  } else {
    bQnx.className = "status-pill warn";
    tQnx.textContent = "QNX 8.0 :9100 Standby";
  }

  const bPosix = document.getElementById("badge-posix");
  const tPosix = document.getElementById("badge-posix-text");
  if (state.posixConnected) {
    bPosix.className = "status-pill online";
    tPosix.textContent = "Host dev build :9101";
  } else {
    bPosix.className = "status-pill";
    tPosix.textContent = "Host dev build: off";
  }

  state.activeMode = state.qnxConnected ? "QNX8" : "HOST_DEV";
  const activeOs = state.qnxConnected
    ? (snap.qnx8_status && snap.qnx8_status.os) || "QNX 8.0 Microkernel"
    : state.posixConnected
    ? "Host dev build (not QNX): UI preview only, not timed"
    : "Waiting for the QNX 8.0 target on :9100";
  const pill = document.getElementById("target-pill");
  if (pill) {
    pill.textContent = state.qnxConnected
      ? "Controller: QNX 8.0 target (QEMU :9100)"
      : state.posixConnected
      ? "Controller: host dev build (not timed)"
      : "Controller: waiting for QNX 8.0 target";
    pill.classList.toggle("active-qnx", state.qnxConnected);
  }
  document.getElementById("offline-card").classList.toggle("hidden", state.qnxConnected);
  document.getElementById("hero-metric").classList.toggle("offline", !state.qnxConnected);
  document.querySelector(".kpi-missed").classList.toggle("dev-mode", !state.qnxConnected);
  document.getElementById("label-missed").textContent = state.qnxConnected
    ? "Reject bin"
    : "Reject bin (dev build)";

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
  const fmt = (us) => (us >= 1000 ? `${(us / 1000).toFixed(2)}ms` : `${us.toFixed(0)}\u03BCs`);
  const q = state.bench.QNX8;
  document.getElementById("stat-qnx-window").textContent =
    `\u00B1${factory.getDeadlineWindowMs().toFixed(1)} ms`;
  if (q.total === 0) {
    document.getElementById("stat-qnx-ontime").textContent = "\u2013";
    document.getElementById("stat-qnx-max").textContent = "\u2013";
  } else {
    document.getElementById("stat-qnx-ontime").textContent = `${q.hits} / ${q.total}`;
    document.getElementById("stat-qnx-max").textContent = fmt(q.maxUs);
  }

  syncChuteCountersUI();
}

function drawJitterOscilloscope() {
  if (deadlineCharts) deadlineCharts.setDeadlineMs(factory.getDeadlineWindowMs());
  const W = scopeCanvas.width;
  const H = scopeCanvas.height;
  const plotW = W - 44; // Dedicated 44px right Y-axis label gutter

  scopeCtx.fillStyle = "#06080b";
  scopeCtx.fillRect(0, 0, W, H);

  scopeCtx.strokeStyle = "rgba(46, 54, 68, 0.45)";
  scopeCtx.lineWidth = 1;
  for (let y = 22; y < H - 18; y += 32) {
    scopeCtx.beginPath();
    scopeCtx.moveTo(0, y + 0.5);
    scopeCtx.lineTo(plotW, y + 0.5);
    scopeCtx.stroke();
  }

  // Subtle vertical axis divider separating plot area from right Y-axis labels
  scopeCtx.strokeStyle = "rgba(46, 54, 68, 0.35)";
  scopeCtx.beginPath();
  scopeCtx.moveTo(plotW + 0.5, 8);
  scopeCtx.lineTo(plotW + 0.5, H - 20);
  scopeCtx.stroke();

  const mapY = (us) => {
    const clamped = Math.max(10, Math.min(55000, us));
    const norm = (Math.log10(clamped) - 1.0) / (Math.log10(55000) - 1.0);
    return H - 22 - norm * (H - 38);
  };

  const deadlineUs = factory.getDeadlineWindowMs() * 1000.0;
  const dy = Math.round(mapY(deadlineUs)) + 0.5;
  scopeCtx.save();
  scopeCtx.strokeStyle = "#ff3344";
  scopeCtx.lineWidth = 1.4;
  scopeCtx.setLineDash([5, 4]);
  scopeCtx.beginPath();
  scopeCtx.moveTo(0, dy);
  scopeCtx.lineTo(plotW, dy);
  scopeCtx.stroke();
  scopeCtx.setLineDash([]);

  const dlText = `VALVE DEADLINE \u00B1${(deadlineUs / 1000).toFixed(1)}ms`;
  scopeCtx.font = "600 9.5px 'JetBrains Mono', monospace";
  const dlW = Math.ceil(scopeCtx.measureText(dlText).width);
  const dlPillY = Math.max(4, dy - 17);
  scopeCtx.fillStyle = "rgba(6, 8, 11, 0.9)";
  scopeCtx.fillRect(6, dlPillY, dlW + 10, 14);
  scopeCtx.strokeStyle = "rgba(255, 51, 68, 0.4)";
  scopeCtx.lineWidth = 1;
  scopeCtx.strokeRect(6.5, dlPillY + 0.5, dlW + 9, 13);
  scopeCtx.fillStyle = "#ff8590";
  scopeCtx.fillText(dlText, 11, dlPillY + 10.5);
  scopeCtx.restore();

  // Right gutter Y-axis reference labels (never crossed by grid or dashed deadline line)
  scopeCtx.fillStyle = "#94a3b8";
  scopeCtx.font = "500 11px 'JetBrains Mono', monospace";
  for (const ref of [50, 500, 5000, 25000]) {
    const ry = mapY(ref);
    const lbl = ref >= 1000 ? `${ref / 1000}ms` : `${ref}\u03BCs`;
    scopeCtx.fillText(lbl, plotW + 6, ry + 3);
  }

  const pts = state.scopeTrace;
  if (pts.length > 0) {
    const maxPts = 58;
    const stepX = (plotW - 18) / maxPts;

    for (let i = 0; i < pts.length; i++) {
      const x = 10 + i * stepX;
      const y = mapY(pts[i].absJitterUs);
      const isQnx = pts[i].mode === "QNX8";

      if (i > 0) {
        scopeCtx.strokeStyle = isQnx ? "#2ee59d" : "#f5a623";
        scopeCtx.lineWidth = 1.9;
        scopeCtx.beginPath();
        scopeCtx.moveTo(10 + (i - 1) * stepX, mapY(pts[i - 1].absJitterUs));
        scopeCtx.lineTo(x, y);
        scopeCtx.stroke();
      }

      scopeCtx.fillStyle = pts[i].hit ? (isQnx ? "#2ee59d" : "#f5a623") : "#ff3344";
      scopeCtx.fillRect(x - 2, y - 2, 4, 4);
    }
  }

  scopeCtx.font = "500 11px 'JetBrains Mono', monospace";
  scopeCtx.fillStyle = "#2ee59d";
  scopeCtx.fillRect(10, H - 11, 8, 3);
  scopeCtx.fillStyle = "#94a3b8";
  scopeCtx.fillText("OUR ACTUATOR THREAD ON QNX 8.0 (SCHED_FIFO + PULSE)", 22, H - 7);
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
        appendLog(
          "pulse-log",
          `<span class="log-qnx">PIR/beam edge</span> ${msg.material || "no object seen"}${msg.scheduled ? ` &rarr; C0${msg.nozzle}` : ""}`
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
          const where = outcome.hit ? `chute 0${msg.nozzle}` : "reject bin";
          appendLog(
            "pulse-log",
            `<span class="log-dev">dev build &middot; #${msg.item_id} ${msg.material} &rarr; ${where} (not timed)</span>`
          );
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

        const jText = absJ >= 1000 ? `${(absJ / 1000).toFixed(2)}ms` : `${absJ.toFixed(0)}\u03BCs`;
        const tag = onTime
          ? `<span class="log-hit">\u2713 ON TIME C0${msg.nozzle}</span>`
          : `<span class="log-miss">\u2717 LATE C0${msg.nozzle}</span>`;

        const lateTag = lateDecision ? ` &middot; <span class="log-miss">decision late (target already past)</span>` : "";
        const origin = msg.origin === "QNX_VISION" ? " &middot; QNX vision" : msg.origin === "GPIO_SENSOR" ? " &middot; PIR gate" : "";
        const gpio = msg.gpio ? ` &middot; GPIO ${Number(msg.gpio_us).toFixed(0)}\u03BCs` : "";
        appendLog(
          "pulse-log",
          `${tag} QNX #${msg.item_id} ${msg.material} &middot; ${jText}${lateTag}${origin}${gpio}`
        );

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
    pill.textContent = "160\u00D7100 RGBA \u00B7 Isolated";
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
    pill.textContent = "Webcam \u00B7 Pixel Classifier";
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
  const winMs = factory.getDeadlineWindowMs().toFixed(1);
  document.getElementById("val-belt-speed").textContent = `${spd.toFixed(1)} m/s (\u00B1${winMs}ms)`;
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

      const cls =
        trig.material === "METAL"
          ? "log-metal"
          : trig.material === "HAZARD"
          ? "log-hazard"
          : "log-plastic";
      appendLog(
        "cv-detection-log",
        `<span class="${cls}">#${trig.trackId} ${trig.material}</span> ` +
          `S:${trig.meanSat.toFixed(2)} R:${trig.specRatio.toFixed(2)} &rarr; C0${trig.nozzle} ${(jobCmd.delay_us / 1000).toFixed(0)}ms`
      );
    }
  }

  // Keep the headset wall live while the belt is paused too (throttled to 5 Hz inside)
  factory.updateVRWallOverlay(state.activeBanner, factory.counts);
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
    pill.textContent = `QNX ${msg.classifier} \u00B7 ${Number(msg.fps).toFixed(0)} fps \u00B7 ${Number(msg.proc_us).toFixed(0)}\u03BCs/frame`;
  }
}

function handleQnxSort(msg) {
  if (!isPrimaryTarget(msg.target)) return;
  const snap = state.frameSnapshots.get(msg.frame);
  const linked = snap ? factory.associateRemoteSort(msg.item_id, snap, msg.measured_x_m, msg.nozzle) : false;
  const cls = msg.material === "METAL" ? "log-metal" : msg.material === "HAZARD" ? "log-hazard" : "log-plastic";
  appendLog(
    "cv-detection-log",
    `<span class="log-qnx">QNX</span> <span class="${cls}">#${msg.track_id} ${msg.material}</span> ` +
      `&rarr; C0${msg.nozzle} in ${(msg.travel_us / 1000).toFixed(0)}ms &middot; decided ${Number(msg.latency_us).toFixed(0)}\u03BCs after capture` +
      (state.liveWebcamMode || linked ? "" : " &middot; (no belt item)")
  );
}

function drawQnxOverlay() {
  if (performance.now() - state.qnxBlobsTs > 400) return;
  const ctx = cvOutCanvas.getContext("2d");
  const sx = cvOutCanvas.width / FRAME_W;
  const sy = cvOutCanvas.height / FRAME_H;
  ctx.save();
  ctx.setLineDash([4, 3]);
  ctx.lineWidth = 1.4;
  ctx.font = "600 9.5px 'JetBrains Mono', monospace";
  for (const b of state.qnxBlobs) {
    const x = b.x0 * sx - 3;
    const y = b.y0 * sy - 3;
    const w = (b.x1 - b.x0) * sx + 6;
    const h = (b.y1 - b.y0) * sy + 6;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    ctx.strokeRect(x, y, w, h);
    const label = `QNX ${b.material}`;
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = "rgba(8, 10, 14, 0.9)";
    ctx.fillRect(x, y + h + 1, tw + 8, 13);
    ctx.fillStyle = "#f4f4f5";
    ctx.fillText(label, x + 4, y + h + 11);
  }
  ctx.restore();
}

function setVisionMode(mode) {
  state.visionMode = mode;
  const bB = document.getElementById("btn-vision-browser");
  const bQ = document.getElementById("btn-vision-qnx");
  bB.className = mode === "BROWSER" ? "seg-btn active-posix" : "seg-btn";
  bQ.className = mode === "QNX" ? "seg-btn active-qnx" : "seg-btn";
  document.getElementById("cv-source-pill").textContent =
    mode === "QNX" ? "Frames \u2192 QNX 8.0 classifier" : state.liveWebcamMode ? "Webcam \u00B7 Pixel Classifier" : "Overhead camera \u00B7 pixels only";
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
  tag.className = hw.gpio ? "meta-tag ok" : "meta-tag";
  const pins = (hw.valves || []).map((p, i) => (p >= 0 ? `C0${i + 1}\u2192${p}` : `C0${i + 1}\u2192\u2013`)).join(" ");
  setKv("io-valves", hw.gpio ? `${pins} \u00B7 ${hw.valve_ms}ms \u00B7 ${hw.valve_opens} opens` : `${pins || "\u2013"} (not wired)`, hw.gpio ? "ok" : "muted");
  setKv("io-servo", hw.servo >= 0 ? `GPIO${hw.servo} PWM 50 Hz` : "off", hw.gpio && hw.servo >= 0 ? "ok" : "muted");
  setKv("io-presence", hw.presence >= 0 ? `GPIO${hw.presence} \u00B7 ${hw.presence_count} edges` : "off", hw.gpio && hw.presence >= 0 ? "ok" : "muted");
  setKv("io-distance", hw.distance_cm === null || hw.distance_cm === undefined ? "no echo" : `${Number(hw.distance_cm).toFixed(1)} cm`, hw.distance_cm != null ? "ok" : "muted");
  setKv("io-thermal", hw.thermal_c === null || hw.thermal_c === undefined ? "no /dev/thermal" : `${Number(hw.thermal_c).toFixed(1)} \u00B0C`, hw.thermal_c != null ? "ok" : "muted");
  if (msg.camera !== undefined) {
    setKv("io-camera", caps && caps.camapi ? msg.camera : "camapi not built", caps && caps.camapi ? "ok" : "muted");
  }
  if (vis.frames !== undefined) {
    setKv(
      "io-vision",
      vis.frames > 0
        ? `${vis.classifier} \u00B7 ${Number(vis.fps).toFixed(0)} fps \u00B7 ${Number(vis.proc_us).toFixed(0)}\u03BCs \u00B7 ${vis.triggers} sorts`
        : `${vis.classifier} \u00B7 waiting for frames`,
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
    tag.className = "meta-tag busy";
  } else if (t.state === "error") {
    tag.textContent = "failed";
    tag.className = "meta-tag err";
    appendLog("pulse-log", `<span class="log-miss">trace failed</span> ${(t.log || []).slice(-1)[0] || ""}`);
  } else if (t.state === "done") {
    tag.textContent = "ready";
    tag.className = "meta-tag ok";
    const s = t.summary || {};
    const lat = s.actuator_ready_to_running_us;
    setKv("trace-wakeups", `${s.actuator_wakeups ?? 0} in ${Number(s.duration_ms || 0).toFixed(0)} ms`);
    setKv("trace-lat-med", lat ? `${lat.median.toFixed(1)} \u03BCs` : "\u2013", lat ? "ok" : "muted");
    setKv("trace-lat-max", lat ? `${lat.max.toFixed(1)} \u03BCs` : "\u2013", lat ? "ok" : "muted");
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

drawJitterOscilloscope();
syncChuteCountersUI();
connectEventStream();
postCmd({ action: "SET_BELT", speed_mm_s: Math.round(Number(document.getElementById("slider-belt-speed").value) * 100) });
setStressThreads(state.stressThreads);
fetch("/api/status")
  .then((r) => r.json())
  .then(updateBadges)
  .catch(() => {});
