/**
 * QNX // OPTISORT XR — Actuator deadline charts (Apache ECharts).
 *
 *   timeline:  every valve firing of our actuator thread on QNX, lateness in ms,
 *              green band = the belt's deadline window, dashed red line = the deadline
 *   histogram: where the firings land inside the window (and how many are late)
 *
 * Uses the global `echarts` (classic <script> from the CDN). If it is missing the caller keeps
 * the old canvas oscilloscope.
 */

const C = {
  text: "#a1a1aa",
  muted: "#71717a",
  grid: "rgba(255,255,255,0.06)",
  axis: "rgba(255,255,255,0.14)",
  ok: "#10b981",
  okBand: "rgba(16,185,129,0.07)",
  late: "#ef4444",
  metal: "#60a5fa",
  plastic: "#34d399",
  hazard: "#f59e0b",
  line: "rgba(161,161,170,0.35)",
  tooltipBg: "rgba(18,18,21,0.96)",
};
const MONO = "JetBrains Mono, SF Mono, Menlo, monospace";
const MAX_POINTS = 120;

function matColor(m) {
  return m === "METAL" ? C.metal : m === "HAZARD" ? C.hazard : C.plastic;
}

function fmtMs(ms) {
  return ms < 1 ? `${(ms * 1000).toFixed(0)} μs` : `${ms.toFixed(2)} ms`;
}

export class DeadlineCharts {
  static available() {
    return typeof window !== "undefined" && typeof window.echarts !== "undefined";
  }

  constructor(timelineEl, histEl) {
    this.tl = window.echarts.init(timelineEl, null, { renderer: "canvas" });
    this.hist = window.echarts.init(histEl, null, { renderer: "canvas" });
    this.firings = [];
    this.deadlineMs = 5.8;
    this._pending = false;
    this._initOptions();
    const ro = new ResizeObserver(() => {
      this.tl.resize();
      this.hist.resize();
    });
    ro.observe(timelineEl);
    ro.observe(histEl);
  }

  _baseAxis() {
    return {
      axisLine: { lineStyle: { color: C.axis } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontFamily: MONO, fontSize: 10.5 },
      splitLine: { lineStyle: { color: C.grid } },
      nameTextStyle: { color: C.muted, fontFamily: MONO, fontSize: 10.5 },
    };
  }

  _initOptions() {
    const tooltip = {
      backgroundColor: C.tooltipBg,
      borderColor: C.axis,
      textStyle: { color: "#f4f4f5", fontFamily: MONO, fontSize: 11.5 },
    };
    this.tl.setOption({
      backgroundColor: "transparent",
      animationDurationUpdate: 250,
      textStyle: { fontFamily: MONO },
      grid: { left: 44, right: 14, top: 26, bottom: 26 },
      tooltip: {
        ...tooltip,
        trigger: "item",
        formatter: (p) => {
          const f = p.data && p.data.f;
          if (!f) return "";
          const verdict = f.hit
            ? `<span style="color:${C.ok}">✓ on time</span>`
            : `<span style="color:${C.late}">✗ late</span>`;
          return (
            `${verdict} &nbsp;#${f.itemId}<br/>` +
            `<span style="color:${matColor(f.material)}">${f.material}</span> → chute 0${f.nozzle}<br/>` +
            `lateness <b>${fmtMs(f.ms)}</b> of ${this.deadlineMs.toFixed(1)} ms<br/>` +
            `<span style="color:${C.muted}">${f.origin === "QNX_VISION" ? "decided by QNX vision" : f.origin === "GPIO_SENSOR" ? "PIR / beam gate" : "decided in browser"}</span>`
          );
        },
      },
      xAxis: { ...this._baseAxis(), type: "value", name: "valve firing #", nameLocation: "middle", nameGap: 18, minInterval: 1, splitLine: { show: false } },
      yAxis: { ...this._baseAxis(), type: "value", name: "lateness, ms", nameGap: 10, min: 0 },
      series: [
        {
          name: "trend",
          type: "line",
          showSymbol: false,
          silent: true,
          smooth: 0.3,
          lineStyle: { color: C.line, width: 1.2 },
          data: [],
          markArea: {
            silent: true,
            itemStyle: { color: C.okBand },
            data: [[{ yAxis: 0 }, { yAxis: this.deadlineMs }]],
          },
          markLine: {
            silent: true,
            symbol: "none",
            lineStyle: { color: C.late, type: "dashed", width: 1.4 },
            label: { color: "#fca5a5", fontFamily: MONO, fontSize: 10.5, position: "insideStartTop", formatter: () => `valve deadline ±${this.deadlineMs.toFixed(1)} ms` },
            data: [{ yAxis: this.deadlineMs }],
          },
        },
        {
          name: "firings",
          type: "scatter",
          symbolSize: (v, p) => (p.data && p.data.f && !p.data.f.hit ? 11 : 7),
          itemStyle: {
            color: (p) => (p.data.f.hit ? matColor(p.data.f.material) : C.late),
            borderColor: "rgba(0,0,0,0.5)",
            borderWidth: 1,
          },
          data: [],
        },
      ],
      graphic: [
        {
          type: "text",
          left: "center",
          top: "middle",
          id: "empty",
          style: { text: "waiting for valve firings from QNX…", fill: C.muted, font: `12px ${MONO}` },
        },
      ],
    });

    this.hist.setOption({
      backgroundColor: "transparent",
      animationDurationUpdate: 250,
      grid: { left: 44, right: 14, top: 40, bottom: 24 },
      tooltip: { ...tooltip, trigger: "axis", axisPointer: { type: "shadow" }, formatter: (ps) => `${ps[0].name}: <b>${ps[0].value}</b> firings` },
      title: {
        text: "",
        right: 14,
        top: 0,
        textStyle: { color: C.text, fontFamily: MONO, fontSize: 11, fontWeight: 500 },
      },
      xAxis: { ...this._baseAxis(), type: "category", data: [], splitLine: { show: false } },
      yAxis: { ...this._baseAxis(), type: "value", minInterval: 1, name: "firings", nameGap: 8 },
      series: [
        {
          type: "bar",
          barWidth: "62%",
          data: [],
          itemStyle: { borderRadius: [3, 3, 0, 0] },
          label: { show: true, position: "top", color: C.text, fontFamily: MONO, fontSize: 10, formatter: (p) => (p.value ? p.value : "") },
        },
      ],
    });
  }

  setDeadlineMs(ms) {
    if (Math.abs(ms - this.deadlineMs) < 1e-6) return;
    this.deadlineMs = ms;
    this._schedule();
  }

  add(f) {
    this.firings.push({ n: (this.firings.length ? this.firings[this.firings.length - 1].n : 0) + 1, ...f });
    if (this.firings.length > MAX_POINTS) this.firings.shift();
    this._schedule();
  }

  reset() {
    this.firings = [];
    this._schedule();
  }

  _schedule() {
    if (this._pending) return;
    this._pending = true;
    setTimeout(() => {
      this._pending = false;
      this._render();
    }, 120);
  }

  _render() {
    const dl = this.deadlineMs;
    const fs = this.firings;
    const maxMs = fs.reduce((m, f) => Math.max(m, f.ms), 0);
    const yMax = Math.max(dl * 1.25, maxMs * 1.1);

    this.tl.setOption({
      yAxis: { max: Number(yMax.toFixed(2)) },
      xAxis: fs.length ? { min: fs[0].n, max: Math.max(fs[0].n + 10, fs[fs.length - 1].n) } : { min: 0, max: 10 },
      series: [
        {
          data: fs.map((f) => [f.n, f.ms]),
          markArea: { data: [[{ yAxis: 0 }, { yAxis: dl }]] },
          markLine: { data: [{ yAxis: dl }] },
        },
        { data: fs.map((f) => ({ value: [f.n, f.ms], f })) },
      ],
      graphic: [{ id: "empty", invisible: fs.length > 0 }],
    });

    // Bins scale with the window: quarters of the deadline, then "late".
    const edges = [0, dl * 0.05, dl * 0.1, dl * 0.25, dl * 0.5, dl];
    const names = edges.slice(1).map((e, i) => `≤${fmtMs(e).replace(" ", "")}`);
    names.push("late");
    const counts = new Array(names.length).fill(0);
    for (const f of fs) {
      let k = edges.length - 1; // late
      for (let i = 1; i < edges.length; i++) {
        if (f.ms <= edges[i]) {
          k = i - 1;
          break;
        }
      }
      counts[k]++;
    }
    const onTime = fs.filter((f) => f.hit).length;
    const sorted = fs.map((f) => f.ms).sort((a, b) => a - b);
    const median = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : 0;
    this.hist.setOption({
      title: {
        text: fs.length
          ? `${onTime}/${fs.length} on time · median ${fmtMs(median)} · worst ${fmtMs(maxMs)}`
          : "",
      },
      xAxis: { data: names },
      series: [
        {
          data: counts.map((v, i) => ({
            value: v,
            itemStyle: { color: i === counts.length - 1 ? C.late : C.ok, opacity: i === counts.length - 1 ? 0.9 : 0.55 + 0.45 * (1 - i / counts.length) },
          })),
        },
      ],
    });
  }
}
