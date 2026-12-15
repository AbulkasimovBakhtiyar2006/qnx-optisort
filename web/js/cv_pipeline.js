/**
 * QNX-OptiSort XR — Pixel-Only Computer Vision & Material Filter Pipeline
 *
 * STRICT ISOLATION GUARANTEE:
 *   This module has ZERO imports or references to Three.js scene objects or simulation coordinates.
 *   It operates strictly on a raw 160x100 RGBA pixel buffer obtained via Canvas2D getImageData()
 *   from either:
 *     (A) The isolated overhead optical gantry camera watching the conveyor belt, OR
 *     (B) Live physical camera feed (Meta Quest 3S camera / MacBook webcam via getUserMedia).
 */

export class CVPipeline {
  constructor(outputCanvas, rawWorkCanvas) {
    this.outCanvas = outputCanvas;
    this.outCtx = outputCanvas.getContext("2d", { willReadFrequently: false });

    this.workCanvas = rawWorkCanvas;
    this.workW = 160;
    this.workH = 100;
    this.workCanvas.width = this.workW;
    this.workCanvas.height = this.workH;
    this.workCtx = this.workCanvas.getContext("2d", { willReadFrequently: true });

    this.filteredImg = this.workCtx.createImageData(this.workW, this.workH);

    // Pre-allocate segmentation & BFS buffers once (zero per-frame TypedArray GC churn)
    const gw = this.workW >> 1;
    const gh = this.workH >> 1;
    this.lumaBuf = new Float32Array(this.workW * this.workH);
    this.fgMask = new Uint8Array(gw * gh);
    this.visited = new Uint8Array(gw * gh);
    this.qx = new Int16Array(gw * gh);
    this.qy = new Int16Array(gw * gh);

    this.activeFilter = "RAW_HUD"; // RAW_HUD | SPECULAR_METAL | SOBEL_CONTOUR | SPECTRAL_HSV
    this.noisePercent = 0;         // 0..28% artificial sensor noise (proves live pixel processing)
    this.exposureGain = 1.0;       // 0.65..1.40

    // Calibrated optical camera field-of-view over conveyor belt:
    // Camera center X = -0.70m, FOV width = 0.80m -> X range [-1.10m .. -0.30m] (5.0 mm/px)
    this.camLeftWorldX = -1.10;
    this.camSpanWorldX = 0.80;
    this.triggerGatePx = 98; // Optical laser trigger line at X = -1.10 + (98/160)*0.80 = -0.61 m

    // Multi-frame blob tracker (strictly in pixel coordinates)
    this.tracks = [];
    this.nextTrackId = 1;

    this.frameCounter = 0;
    this.lastFpsTs = performance.now();
    this.measuredFps = 30;
  }

  setFilter(filterName) {
    this.activeFilter = filterName;
  }

  setNoise(pct) {
    this.noisePercent = Math.max(0, Math.min(35, Number(pct) || 0));
  }

  setExposure(gainPct) {
    this.exposureGain = Math.max(0.5, Math.min(1.6, (Number(gainPct) || 100) / 100));
  }

  /**
   * Process a single raw visual frame (HTMLCanvasElement or HTMLVideoElement).
   * Returns newly triggered conveyor sort events (when liveCameraMode === false)
   * plus all currently visible pixel detections for HUD / VR display.
   */
  processFrame(sourceDrawable, liveCameraMode = false) {
    const W = this.workW;
    const H = this.workH;

    try {
      this.workCtx.drawImage(sourceDrawable, 0, 0, W, H);
    } catch (_) {
      return { detections: [], newlyTriggered: [] };
    }

    const frame = this.workCtx.getImageData(0, 0, W, H);
    const src = frame.data;
    const dst = this.filteredImg.data;

    // 1. Apply live optical exposure gain & optional sensor noise directly to raw pixels
    const gain = this.exposureGain;
    const noiseAmp = this.noisePercent * 2.35;
    if (gain !== 1.0 || noiseAmp > 0) {
      for (let i = 0; i < src.length; i += 4) {
        const n = noiseAmp > 0 ? (Math.random() - 0.5) * 2.0 * noiseAmp : 0;
        src[i]     = Math.max(0, Math.min(255, src[i] * gain + n));
        src[i + 1] = Math.max(0, Math.min(255, src[i + 1] * gain + n));
        src[i + 2] = Math.max(0, Math.min(255, src[i + 2] * gain + n));
      }
    }

    // 2. Per-pixel feature maps on 2x grid (80x50) using pre-allocated TypedArrays
    const gw = W >> 1;
    const gh = H >> 1;
    const fgMask = this.fgMask;
    const lumaBuf = this.lumaBuf;
    fgMask.fill(0);
    lumaBuf.fill(0);

    for (let y = 0; y < H; y++) {
      const rowOff = y * W;
      for (let x = 0; x < W; x++) {
        const idx = (rowOff + x) << 2;
        lumaBuf[rowOff + x] = 0.299 * src[idx] + 0.587 * src[idx + 1] + 0.114 * src[idx + 2];
      }
    }

    // Estimate background luminance in live camera mode vs dark rubber conveyor belt
    let bgLuma = 38.0;
    if (liveCameraMode) {
      let borderSum = 0;
      let borderCnt = 0;
      for (let x = 0; x < W; x += 4) {
        borderSum += lumaBuf[x] + lumaBuf[(H - 1) * W + x];
        borderCnt += 2;
      }
      bgLuma = borderSum / Math.max(1, borderCnt);
    }

    // Initialize 1px outer border of dst to opaque dark #080a0e so zero uninitialized border artifacts appear
    for (let x = 0; x < W; x++) {
      const topIdx = x << 2;
      const botIdx = ((H - 1) * W + x) << 2;
      dst[topIdx] = 8;
      dst[topIdx + 1] = 10;
      dst[topIdx + 2] = 14;
      dst[topIdx + 3] = 255;
      dst[botIdx] = 8;
      dst[botIdx + 1] = 10;
      dst[botIdx + 2] = 14;
      dst[botIdx + 3] = 255;
    }
    for (let y = 1; y < H - 1; y++) {
      const leftIdx = (y * W) << 2;
      const rightIdx = (y * W + (W - 1)) << 2;
      dst[leftIdx] = 8;
      dst[leftIdx + 1] = 10;
      dst[leftIdx + 2] = 14;
      dst[leftIdx + 3] = 255;
      dst[rightIdx] = 8;
      dst[rightIdx + 1] = 10;
      dst[rightIdx + 2] = 14;
      dst[rightIdx + 3] = 255;
    }

    // 3. Render selected industrial vision filter + build foreground segmentation mask
    const filter = this.activeFilter;
    for (let y = 1; y < H - 1; y++) {
      const yOff = y * W;
      for (let x = 1; x < W - 1; x++) {
        const p = yOff + x;
        const i = p << 2;
        const r = src[i];
        const g = src[i + 1];
        const b = src[i + 2];

        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const delta = maxC - minC;
        const sat = maxC > 8 ? delta / maxC : 0;
        const val = maxC / 255.0;

        // 3x3 Sobel gradient magnitude
        const gx =
          -lumaBuf[p - W - 1] + lumaBuf[p - W + 1] -
          2 * lumaBuf[p - 1] + 2 * lumaBuf[p + 1] -
          lumaBuf[p + W - 1] + lumaBuf[p + W + 1];
        const gy =
          -lumaBuf[p - W - 1] - 2 * lumaBuf[p - W] - lumaBuf[p - W + 1] +
          lumaBuf[p + W - 1] + 2 * lumaBuf[p + W] + lumaBuf[p + W + 1];
        const edgeMag = Math.min(255, Math.hypot(gx, gy) * 0.45);

        // Foreground test:
        // On conveyor belt: belt surface lies within Y=[15..85] on 160x100 sensor
        let isFg = false;
        if (!liveCameraMode) {
          if (y >= 15 && y <= H - 15) {
            isFg = (maxC > 68) || (sat > 0.28 && maxC > 44);
          }
        } else {
          // Live physical camera: highlight salient objects with high chromaticity, specular edges, or contrast
          if (x > 10 && x < W - 10 && y > 9 && y < H - 9) {
            isFg = (sat > 0.36 && maxC > 55) || (edgeMag > 62 && Math.abs(lumaBuf[p] - bgLuma) > 34);
          }
        }

        if (isFg) {
          fgMask[(y >> 1) * gw + (x >> 1)] = 1;
        }

        // Write filtered pixel visualization
        if (filter === "RAW_HUD") {
          dst[i] = r;
          dst[i + 1] = g;
          dst[i + 2] = b;
          dst[i + 3] = 255;
        } else if (filter === "SPECULAR_METAL") {
          // Specular Metallicity Response: high value + low saturation + strong metallic edge sheen
          const metalScore = Math.max(0, (val - 0.28) * (1.0 - sat * 1.45)) + (edgeMag / 255.0) * 0.35;
          const chromaScore = sat * val;
          dst[i]     = Math.min(255, chromaScore * 240 + metalScore * 45);
          dst[i + 1] = Math.min(255, metalScore * 255);
          dst[i + 2] = Math.min(255, metalScore * 255 + chromaScore * 110);
          dst[i + 3] = 255;
        } else if (filter === "SOBEL_CONTOUR") {
          dst[i]     = Math.min(255, edgeMag * 0.25);
          dst[i + 1] = Math.min(255, edgeMag * 1.25);
          dst[i + 2] = Math.min(255, edgeMag * 0.75);
          dst[i + 3] = 255;
        } else if (filter === "SPECTRAL_HSV") {
          if (!isFg) {
            dst[i] = 10;
            dst[i + 1] = 15;
            dst[i + 2] = 26;
          } else if (sat < 0.26) {
            // Metallic neutral reflectance -> bright cyan
            dst[i] = 0;
            dst[i + 1] = 230;
            dst[i + 2] = 255;
          } else if (r > g * 1.25 && r > b * 1.35) {
            // Warm hazard / battery signature -> warning red-amber
            dst[i] = 255;
            dst[i + 1] = 95;
            dst[i + 2] = 35;
          } else {
            // Polymer / PET chromatic signature -> neon emerald
            dst[i] = 20;
            dst[i + 1] = 240;
            dst[i + 2] = 125;
          }
          dst[i + 3] = 255;
        }
      }
    }

    // 4. Connected-Component Blob Extraction on 2x downsampled mask (zero per-frame allocations)
    const visited = this.visited;
    const qx = this.qx;
    const qy = this.qy;
    visited.fill(0);
    qx.fill(0);
    qy.fill(0);
    const blobs = [];

    const minBlobCells = liveCameraMode ? 12 : 6;
    const maxBlobCells = liveCameraMode ? 1100 : 500;

    for (let gy0 = 1; gy0 < gh - 1; gy0++) {
      for (let gx0 = 1; gx0 < gw - 1; gx0++) {
        const startIdx = gy0 * gw + gx0;
        if (!fgMask[startIdx] || visited[startIdx]) continue;

        let head = 0;
        let tail = 0;
        qx[tail] = gx0;
        qy[tail] = gy0;
        tail++;
        visited[startIdx] = 1;

        let sumX = 0, sumY = 0, count = 0;
        let minX = gx0, maxX = gx0, minY = gy0, maxY = gy0;
        let sumR = 0, sumG = 0, sumB = 0, sumSat = 0, specPixels = 0;

        while (head < tail) {
          const cx = qx[head];
          const cy = qy[head];
          head++;
          count++;
          sumX += cx;
          sumY += cy;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          // Sample original RGB pixel at (cx*2, cy*2)
          const pIdx = ((cy * 2) * W + (cx * 2)) << 2;
          const pr = src[pIdx];
          const pg = src[pIdx + 1];
          const pb = src[pIdx + 2];
          sumR += pr;
          sumG += pg;
          sumB += pb;
          const pMax = Math.max(pr, pg, pb);
          const pMin = Math.min(pr, pg, pb);
          const pSat = pMax > 8 ? (pMax - pMin) / pMax : 0;
          sumSat += pSat;
          if (pMax > 170 && pSat < 0.22) {
            specPixels++;
          }

          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = cx + dx;
              const ny = cy + dy;
              if (nx <= 0 || nx >= gw - 1 || ny <= 0 || ny >= gh - 1) continue;
              const nIdx = ny * gw + nx;
              if (fgMask[nIdx] && !visited[nIdx]) {
                visited[nIdx] = 1;
                qx[tail] = nx;
                qy[tail] = ny;
                tail++;
              }
            }
          }
        }

        if (count >= minBlobCells && count <= maxBlobCells) {
          const meanR = sumR / count;
          const meanG = sumG / count;
          const meanB = sumB / count;
          const meanSat = sumSat / count;
          const specRatio = specPixels / count;

          // Pixel-level material classification (Metal vs Plastic vs Hazard)
          let material = "PLASTIC";
          let nozzle = 2;
          let confidence = 0.88;

          if (meanSat < 0.26 || specRatio > 0.16) {
            material = "METAL";
            nozzle = 1;
            confidence = Math.min(0.99, 0.82 + (0.28 - Math.min(0.28, meanSat)) + specRatio * 0.4);
          } else if (meanR > meanG * 1.25 && meanR > meanB * 1.4) {
            material = "HAZARD";
            nozzle = 3;
            confidence = Math.min(0.99, 0.84 + meanSat * 0.16);
          } else {
            material = "PLASTIC";
            nozzle = 2;
            confidence = Math.min(0.99, 0.83 + meanSat * 0.16);
          }

          blobs.push({
            cx: (sumX / count) * 2.0,
            cy: (sumY / count) * 2.0,
            x0: minX * 2,
            y0: minY * 2,
            x1: maxX * 2 + 2,
            y1: maxY * 2 + 2,
            areaPx: count * 4,
            meanSat,
            specRatio,
            material,
            nozzle,
            confidence,
          });
        }
      }
    }

    // 5. Multi-frame centroid association & optical trigger-gate crossing check
    const newlyTriggered = [];
    if (!liveCameraMode) {
      for (const t of this.tracks) t.matched = false;

      for (const b of blobs) {
        let bestTrack = null;
        let bestDist = 72.0;
        for (const t of this.tracks) {
          if (t.matched) continue;
          // Conveyor moves left-to-right (+X); widened radius for 13.3 Hz sampling on 160x100 grid
          const dx = b.cx - t.cx;
          const dy = b.cy - t.cy;
          if (dx >= -6 && dx < 65 && Math.abs(dy) < 22) {
            const d = Math.hypot(dx, dy);
            if (d < bestDist) {
              bestDist = d;
              bestTrack = t;
            }
          }
        }

        if (bestTrack) {
          const prevCx = bestTrack.cx;
          bestTrack.cx = b.cx;
          bestTrack.cy = b.cy;
          bestTrack.bbox = [b.x0, b.y0, b.x1, b.y1];
          bestTrack.material = b.material;
          bestTrack.nozzle = b.nozzle;
          bestTrack.confidence = b.confidence;
          bestTrack.specRatio = b.specRatio;
          bestTrack.meanSat = b.meanSat;
          bestTrack.matched = true;
          bestTrack.age++;

          if (!bestTrack.triggered && prevCx < this.triggerGatePx && b.cx >= this.triggerGatePx) {
            bestTrack.triggered = true;
            const measuredBeltX_m = this.camLeftWorldX + (b.cx / W) * this.camSpanWorldX;
            newlyTriggered.push({
              trackId: bestTrack.id,
              material: bestTrack.material,
              nozzle: bestTrack.nozzle,
              confidence: bestTrack.confidence,
              specRatio: bestTrack.specRatio,
              meanSat: bestTrack.meanSat,
              cx: b.cx,
              cy: b.cy,
              measuredBeltX_m,
            });
          }
        } else {
          // Frame-rate-independent catch-up gate: if a newly created track is first seen
          // already inside [triggerGatePx, triggerGatePx + 42], trigger immediately
          const catchupGate =
            b.cx >= this.triggerGatePx && b.cx <= this.triggerGatePx + 42;
          const tr = {
            id: this.nextTrackId++,
            cx: b.cx,
            cy: b.cy,
            bbox: [b.x0, b.y0, b.x1, b.y1],
            material: b.material,
            nozzle: b.nozzle,
            confidence: b.confidence,
            specRatio: b.specRatio,
            meanSat: b.meanSat,
            triggered: catchupGate || b.cx > this.triggerGatePx + 42,
            matched: true,
            age: 1,
          };
          this.tracks.push(tr);

          if (catchupGate) {
            const measuredBeltX_m = this.camLeftWorldX + (b.cx / W) * this.camSpanWorldX;
            newlyTriggered.push({
              trackId: tr.id,
              material: tr.material,
              nozzle: tr.nozzle,
              confidence: tr.confidence,
              specRatio: tr.specRatio,
              meanSat: tr.meanSat,
              cx: b.cx,
              cy: b.cy,
              measuredBeltX_m,
            });
          }
        }
      }

      this.tracks = this.tracks.filter((t) => t.matched);
    }

    // 6. Upscale filtered 256x160 buffer onto 512x320 output monitor & draw industrial AR HUD
    this.workCtx.putImageData(this.filteredImg, 0, 0);
    const outW = this.outCanvas.width;
    const outH = this.outCanvas.height;
    const scaleX = outW / W;
    const scaleY = outH / H;

    this.outCtx.imageSmoothingEnabled = false;
    this.outCtx.drawImage(this.workCanvas, 0, 0, outW, outH);

    // Draw optical trigger laser line near bottom (avoids top-left badge overlap & guarantees high contrast)
    if (!liveCameraMode) {
      const gx = Math.round(this.triggerGatePx * scaleX) + 0.5;
      this.outCtx.save();
      this.outCtx.strokeStyle = "rgba(255, 102, 26, 0.92)";
      this.outCtx.lineWidth = 1.5;
      this.outCtx.setLineDash([4, 3]);
      this.outCtx.beginPath();
      this.outCtx.moveTo(gx, 0);
      this.outCtx.lineTo(gx, outH - 18);
      this.outCtx.stroke();
      this.outCtx.setLineDash([]);

      const gateText = "TRIG GATE // X=-0.61m";
      this.outCtx.font = "600 9.5px 'JetBrains Mono', monospace";
      const tw = Math.ceil(this.outCtx.measureText(gateText).width);
      const pillX = Math.min(outW - tw - 14, gx + 5);
      const pillY = outH - 37;
      this.outCtx.fillStyle = "rgba(8, 10, 14, 0.88)";
      this.outCtx.fillRect(pillX, pillY, tw + 10, 15);
      this.outCtx.strokeStyle = "rgba(255, 115, 45, 0.45)";
      this.outCtx.lineWidth = 1;
      this.outCtx.strokeRect(pillX + 0.5, pillY + 0.5, tw + 9, 14);
      this.outCtx.fillStyle = "#ffb07a";
      this.outCtx.fillText(gateText, pillX + 5, outH - 26);
      this.outCtx.restore();
    }

    // Draw Cognex/FLIR-style precision corner-bracket reticles & material telemetry tags
    const displayItems = liveCameraMode
      ? blobs.slice(0, 6).map((b, idx) => ({
          id: idx + 1,
          cx: b.cx,
          cy: b.cy,
          bbox: [b.x0, b.y0, b.x1, b.y1],
          material: b.material,
          confidence: b.confidence,
          specRatio: b.specRatio,
          triggered: false,
        }))
      : this.tracks;

    for (const item of displayItems) {
      const [x0, y0, x1, y1] = item.bbox;
      const bx = x0 * scaleX;
      const by = y0 * scaleY;
      const bw = Math.max(14, (x1 - x0) * scaleX);
      const bh = Math.max(14, (y1 - y0) * scaleY);

      let color = "#2ee59d";
      if (item.material === "METAL") color = "#66b3ff";
      else if (item.material === "HAZARD") color = "#ff5500";

      const arm = Math.min(8, bw * 0.32, bh * 0.32);
      this.outCtx.strokeStyle = color;
      this.outCtx.lineWidth = 1.8;
      this.outCtx.beginPath();
      // Top-left bracket
      this.outCtx.moveTo(bx, by + arm);
      this.outCtx.lineTo(bx, by);
      this.outCtx.lineTo(bx + arm, by);
      // Top-right bracket
      this.outCtx.moveTo(bx + bw - arm, by);
      this.outCtx.lineTo(bx + bw, by);
      this.outCtx.lineTo(bx + bw, by + arm);
      // Bottom-left bracket
      this.outCtx.moveTo(bx, by + bh - arm);
      this.outCtx.lineTo(bx, by + bh);
      this.outCtx.lineTo(bx + arm, by + bh);
      // Bottom-right bracket
      this.outCtx.moveTo(bx + bw - arm, by + bh);
      this.outCtx.lineTo(bx + bw, by + bh);
      this.outCtx.lineTo(bx + bw, by + bh - arm);
      this.outCtx.stroke();

      // Precision centroid crosshair
      const cx = item.cx * scaleX;
      const cy = item.cy * scaleY;
      this.outCtx.lineWidth = 1.2;
      this.outCtx.beginPath();
      this.outCtx.moveTo(cx - 5, cy);
      this.outCtx.lineTo(cx + 5, cy);
      this.outCtx.moveTo(cx, cy - 5);
      this.outCtx.lineTo(cx, cy + 5);
      this.outCtx.stroke();

      // Compact technical tag
      const label = `${item.material} ${(item.confidence * 100).toFixed(0)}%`;
      this.outCtx.font = "600 10px 'JetBrains Mono', monospace";
      const labelW = Math.ceil(this.outCtx.measureText(label).width);
      this.outCtx.fillStyle = "rgba(8, 10, 14, 0.9)";
      this.outCtx.fillRect(bx, Math.max(0, by - 15), labelW + 8, 14);
      this.outCtx.fillStyle = color;
      this.outCtx.fillText(label, bx + 4, Math.max(10, by - 4));
    }

    // Bottom technical status bar
    this.outCtx.fillStyle = "rgba(7, 9, 12, 0.9)";
    this.outCtx.fillRect(0, outH - 18, outW, 18);
    this.outCtx.fillStyle = "#cbd5e1";
    this.outCtx.font = "500 9.5px 'JetBrains Mono', monospace";
    this.outCtx.fillText(
      `MODE:${this.activeFilter}  NOISE:${this.noisePercent}%  TARGETS:${displayItems.length}`,
      8,
      outH - 6
    );

    // FPS measurement
    this.frameCounter++;
    const now = performance.now();
    if (now - this.lastFpsTs >= 1000) {
      this.measuredFps = this.frameCounter;
      this.frameCounter = 0;
      this.lastFpsTs = now;
    }

    return {
      detections: displayItems,
      newlyTriggered,
      fps: this.measuredFps,
    };
  }
}
