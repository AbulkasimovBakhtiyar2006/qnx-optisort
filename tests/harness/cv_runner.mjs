// Runs the REAL web/js/cv_pipeline.js in Node (no browser): canvas / 2D context are stubbed.
//   node cv_runner.mjs <cv_pipeline.js> <frames.bin>
// Same input format as vision_parity_harness.c; prints one JSON line per frame.
//
// cv_pipeline.js is an ES module with a .js extension and the repo has no package.json, so
// Node would treat it as CommonJS. The file is copied unchanged to a temp .mjs and imported
// from there; web/ is not touched.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [, , modPath, framesPath] = process.argv;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cvrun-"));
const copy = path.join(tmp, "cv_pipeline.mjs");
fs.copyFileSync(modPath, copy);
const { CVPipeline } = await import(pathToFileURL(copy).href);
fs.rmSync(tmp, { recursive: true, force: true });

const W = 160, H = 100, FB = W * H * 4;

function noopContext(width, height) {
  const target = { measureText: (t) => ({ width: String(t).length * 6 }) };
  return new Proxy(target, {
    get(t, k) { return k in t ? t[k] : () => {}; },
    set(t, k, v) { t[k] = v; return true; },
  });
}

// Work canvas: drawImage copies the raw frame, getImageData returns it.
let current = null;
const workCtx = {
  drawImage(src) { current = src.data; },
  getImageData() { return { data: new Uint8ClampedArray(current), width: W, height: H }; },
  createImageData(w, h) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
  putImageData() {},
};
const workCanvas = { width: 0, height: 0, getContext: () => workCtx };
const outCanvas = { width: 512, height: 320, getContext: () => noopContext(512, 320) };

const buf = fs.readFileSync(framesPath);
const n = buf.readUInt32LE(0);
const cv = new CVPipeline(outCanvas, workCanvas);
const lines = [];
let off = 4;
for (let i = 0; i < n; i++) {
  const live = buf[off] !== 0;
  const seq = buf.readUInt32LE(off + 4);
  const data = new Uint8ClampedArray(buf.subarray(off + 8, off + 8 + FB));
  off += 8 + FB;
  const res = cv.processFrame({ data }, live);
  // Non-live: detections are the tracks (one per blob after association). Live: first 6 blobs only.
  const blobs = res.detections.map((d) => ({
    cx: d.cx, cy: d.cy, x0: d.bbox[0], y0: d.bbox[1], x1: d.bbox[2], y1: d.bbox[3],
    sat: d.meanSat, spec: d.specRatio, material: d.material,
    nozzle: d.nozzle === undefined ? null : d.nozzle, conf: d.confidence,
  }));
  const triggers = res.newlyTriggered.map((t) => ({
    track_id: t.trackId, material: t.material, nozzle: t.nozzle,
    measured_x_m: t.measuredBeltX_m, conf: t.confidence,
  }));
  lines.push(JSON.stringify({ seq, blobs, triggers }));
}
process.stdout.write(lines.join("\n") + "\n");
