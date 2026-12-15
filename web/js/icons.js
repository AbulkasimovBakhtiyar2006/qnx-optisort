/**
 * Waste symbols, drawn on a 48 x 48 grid as stroked paths. One source for the 3D bins, the
 * headset wall, the counters and the logs, so a material always carries the same mark.
 */
export const WASTE_ICONS = {
  // drinks can with a pull tab
  metal: "M13 12c0-3 5-5 11-5s11 2 11 5v24c0 3-5 5-11 5s-11-2-11-5zM13 12c0 3 5 5 11 5s11-2 11-5M21 11.5h6",
  // bottle with a cap and a label
  plastic: "M20 5h8v5h-8zM20 10c0 5-6 6-6 13v17a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3V23c0-7-6-8-6-13M14 26h20M14 35h20",
  // battery with a bolt
  hazard: "M8 14h29a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V17a3 3 0 0 1 3-3zM44 21v6M24.5 17.5l-6 7.5h8l-6 6.5",
  // not sorted
  reject: "M24 7a17 17 0 1 0 .01 0zM17.5 17.5l13 13M30.5 17.5l-13 13",
};

const BY_MATERIAL = { METAL: "metal", PLASTIC: "plastic", HAZARD: "hazard" };

/** Inline SVG element; decorative, because a text label always sits next to it. */
export function wasteIcon(name) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 48 48");
  svg.setAttribute("class", "waste-icon");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", WASTE_ICONS[BY_MATERIAL[name] || name] || WASTE_ICONS.reject);
  svg.append(path);
  return svg;
}

/** The same symbol on a 2D canvas, `size` units wide with its top-left corner at x, y. */
export function drawWasteIcon(ctx, name, x, y, size, color, weight = 3.2) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size / 48, size / 48);
  ctx.strokeStyle = color;
  ctx.lineWidth = weight;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.stroke(new Path2D(WASTE_ICONS[name]));
  ctx.restore();
}
