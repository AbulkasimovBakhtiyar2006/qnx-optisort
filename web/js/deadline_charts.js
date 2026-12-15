/**
 * OptiSort: actuator deadline charts (Apache ECharts).
 *
 *   timeline:  one bar per valve opening of our actuator thread on QNX, height = lateness in ms,
 *              with the belt's deadline window as a line. Grey is on time, red is late.
 *   histogram: how many openings fell into each millisecond of the window, and how many were late.
 *
 * Uses the global `echarts` (classic <script> from the CDN). If it is missing the caller keeps
 * the old canvas oscilloscope.
 */

const C = {
  ink: "#14252c",
  ink2: "#4b5e66",
  grid: "#dce3e5",
  axis: "#9fb0b6",
  normal: "#7d929b",
  late: "#c3161c",
};
const FONT = "Barlow, Helvetica Neue, Arial, sans-serif";
const MAX_POINTS = 120;
const MATERIAL = { METAL: "Metal", PLASTIC: "Plastic", HAZARD: "Li-ion" };

function fmtMs(ms) {
  return ms < 1 ? `${(ms * 1000).toFixed(0)} \u00B5s` : `${ms.toFixed(ms < 100 ? 2 : 0)} ms`;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export class DeadlineCharts {
  static available() {
    return typeof window !== "undefined" && typeof window.echarts !== "undefined";
  }

  constructor(timelineEl, histEl) {
    this.tl = window.echarts.init(timelineEl, null, { renderer: "svg" });
    this.hist = window.echarts.init(histEl, null, { renderer: "svg" });
    this.firings = [];
    this.deadlineMs = 5.8;
    this._pending = false;
    this._initOptions();
    this._render();
    const ro = new ResizeObserver(() => {
      this.tl.resize();
      this.hist.resize();
    });
    ro.observe(timelineEl);
    ro.observe(histEl);
  }

  _initOptions() {
    const axis = {
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: C.ink2, fontFamily: FONT, fontSize: 13 },
      splitLine: { lineStyle: { color: C.grid } },
      nameTextStyle: { color: C.ink2, fontFamily: FONT, fontSize: 13 },
    };
    const category = {
      ...axis,
      type: "category",
      data: [],
      axisLine: { show: true, lineStyle: { color: C.axis } },
      splitLine: { show: false },
    };
    const base = {
      backgroundColor: "transparent",
      animationDuration: 200,
      animationDurationUpdate: 200,
      textStyle: { fontFamily: FONT },
    };
    const tooltip = {
      trigger: "axis",
      axisPointer: { type: "shadow", shadowStyle: { color: "rgba(20,37,44,0.06)" } },
      backgroundColor: C.ink,
      borderWidth: 0,
      textStyle: { color: "#fff", fontFamily: FONT, fontSize: 14 },
    };

    this.tl.setOption({
      ...base,
      grid: { left: 52, right: 72, top: 22, bottom: 28 },
      tooltip: {
        ...tooltip,
        formatter: (ps) => {
          const f = ps[0] && ps[0].data && ps[0].data.f;
          if (!f) return "";
          const by = f.origin === "QNX_VISION" ? "QNX vision" : f.origin === "GPIO_SENSOR" ? "the presence sensor" : "the browser";
          return (
            `<b>${fmtMs(f.ms)}, ${f.hit ? "on time" : "late"}</b><br/>` +
            `${esc(MATERIAL[f.material] || f.material)} #${esc(f.itemId)}, chute ${esc(f.nozzle)}<br/>` +
            `Decided by ${by}`
          );
        },
      },
      xAxis: { ...category, axisLabel: { ...axis.axisLabel, hideOverlap: true, interval: (i, v) => v === "1" || Number(v) % 5 === 0 } },
      yAxis: { ...axis, type: "value", min: 0, axisLabel: { ...axis.axisLabel, formatter: "{value} ms" } },
      series: [
        {
          type: "bar",
          barMaxWidth: 14,
          barCategoryGap: "35%",
          labelLayout: { hideOverlap: true },
          data: [],
          label: { position: ["100%", 0], offset: [5, 0], color: C.late, fontFamily: FONT, fontSize: 13, fontWeight: 600 },
          markLine: {
            silent: true,
            symbol: "none",
            animation: false,
            lineStyle: { color: C.ink, type: "solid", width: 1.5 },
            label: {
              color: C.ink,
              fontFamily: FONT,
              fontSize: 13,
              fontWeight: 600,
              position: "end",
              distance: 8,
              lineHeight: 16,
              formatter: () => `Deadline\n${this.deadlineMs.toFixed(1)} ms`,
            },
            data: [{ yAxis: this.deadlineMs }],
          },
        },
      ],
      graphic: [
        {
          type: "text",
          left: "center",
          top: "middle",
          id: "empty",
          style: { text: "Waiting for the first valve opening from QNX", fill: C.ink2, font: `15px ${FONT}` },
        },
      ],
    });

    this.hist.setOption({
      ...base,
      grid: { left: 8, right: 8, top: 32, bottom: 28 },
      tooltip: {
        ...tooltip,
        formatter: (ps) => `${ps[0].name === "Late" ? "Late" : `${ps[0].name} ms`}: <b>${ps[0].value}</b>`,
      },
      xAxis: { ...category, axisLabel: { ...axis.axisLabel, interval: 0 } },
      yAxis: { ...axis, type: "value", minInterval: 1, axisLabel: { show: false }, splitLine: { show: false } },
      series: [
        {
          type: "bar",
          barCategoryGap: "12%",
          data: [],
          label: { show: true, position: "top", color: C.ink, fontFamily: FONT, fontSize: 14, fontWeight: 600, formatter: (p) => p.value || "" },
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

    // One very late valve must not flatten the rest: the axis stops at three windows, and a bar
    // that runs past the top carries its real value.
    const yMax = Math.ceil(Math.min(Math.max(dl * 1.25, maxMs * 1.08), dl * 3) / 2) * 2;

    // Keep at least 40 slots so the first bars do not start out huge
    const slots = fs.map((f) => String(f.n));
    for (let n = fs.length ? fs[fs.length - 1].n + 1 : 1; slots.length < 40; n++) slots.push(String(n));
    this.tl.setOption({
      xAxis: { data: slots },
      yAxis: { max: yMax, axisLabel: { formatter: (v) => `${v}${v === yMax && maxMs > yMax ? "+" : ""} ms` } },
      series: [
        {
          data: fs.map((f) => ({
            value: Math.min(f.ms, yMax),
            f,
            itemStyle: { color: f.hit ? C.normal : C.late },
            label: { show: f.ms > yMax, formatter: fmtMs(f.ms) },
          })),
          markLine: { data: [{ yAxis: dl }] },
        },
      ],
      graphic: [{ id: "empty", invisible: fs.length > 0 }],
    });

    // One bin per millisecond; the last one is cut at the deadline. "Late" uses the verdict taken
    // when the valve opened, so moving the belt-speed slider does not rewrite history.
    const bins = Math.ceil(dl - 1e-9);
    const names = Array.from({ length: bins }, (_, i) => `${i}–${i === bins - 1 ? Number(dl.toFixed(1)) : i + 1}`);
    names.push("Late");
    const counts = new Array(bins + 1).fill(0);
    for (const f of fs) counts[f.hit ? Math.min(bins - 1, Math.floor(f.ms)) : bins]++;
    this.hist.setOption({
      xAxis: { data: names },
      series: [{ data: counts.map((v, i) => ({ value: v, itemStyle: { color: i === bins ? C.late : C.normal } })) }],
    });
  }
}
