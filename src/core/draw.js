// drawing shared by the screen's overlay and captures
export const LINE_COLOR = "#ffdc00";
export const LINE_WIDTH = 1.5;  // screen px

// a round length (1, 2 or 5 × 10ⁿ µm) no longer than `longest` µm
export const roundMicrons = longest => [5, 2, 1].map(factor => factor * 10 ** Math.floor(Math.log10(longest))).find(length => length <= longest);
export const micronsText = microns => microns >= 1000 ? `${+(microns / 1000).toFixed(3)} mm` : `${+microns.toFixed(3)} µm`;
export const lineLength = (slide, [[x0, y0], [x1, y1]]) => {
  const px = Math.hypot(x1 - x0, y1 - y0);
  return slide.mpp ? micronsText(+(px * slide.mpp).toPrecision(3)) : `${Math.round(px)} px`;
};

// `width` screen px of colour over a dark halo
export function strokeOutline(ctx, path, scale, color = LINE_COLOR, width = LINE_WIDTH) {
  ctx.strokeStyle = "rgba(0, 0, 0, 0.5)";
  ctx.lineWidth = (width + 2) / scale;
  ctx.stroke(path);
  ctx.strokeStyle = color;
  ctx.lineWidth = width / scale;
  ctx.stroke(path);
}

// text upright at (x, y) in output px, outlined in black
export function outlinedText(ctx, text, x, y, color, size) {
  ctx.lineWidth = 2.5 * size;
  ctx.strokeStyle = "rgba(0, 0, 0, 0.7)";
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

// a slide's areas. Each highlight (rings, filled even-odd so a ring inside another is a hole) outlined in its colour, its name upright
// above its topmost point; each measurement (kind "line", one ring of two ends) as a line with end ticks, its length (after its name,
// if any) beside its middle. `toOutput` maps slide px to output px, `size` output px per screen px
export function drawAreas(ctx, slide, areas, toOutput, size) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.lineJoin = ctx.lineCap = "round";
  ctx.font = `500 ${13 * size}px system-ui, sans-serif`;
  for (const area of areas) {
    if (area.kind === "line") {
      const [a, b] = area.ring.map(([x, y]) => toOutput.transformPoint({x, y}));
      const path = new Path2D();
      path.moveTo(a.x, a.y);
      path.lineTo(b.x, b.y);
      // ticks across the ends, and the label on the side of the line facing up
      const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      let [nx, ny] = [-(b.y - a.y) / length, (b.x - a.x) / length];
      if (ny > 0) [nx, ny] = [-nx, -ny];
      for (const {x, y} of [a, b]) {
        path.moveTo(x - 6 * size * nx, y - 6 * size * ny);
        path.lineTo(x + 6 * size * nx, y + 6 * size * ny);
      }
      strokeOutline(ctx, path, 1 / size, area.color, area.width);
      const label = [area.name, lineLength(slide, area.ring)].filter(Boolean).join(": ");
      ctx.textAlign = Math.abs(nx) < 0.3 ? "center" : nx < 0 ? "right" : "left";
      ctx.textBaseline = "middle";
      outlinedText(ctx, label, (a.x + b.x) / 2 + 14 * size * nx, (a.y + b.y) / 2 + 14 * size * ny, area.color, size);
      continue;
    }
    const points = area.rings.map(ring => ring.map(([x, y]) => toOutput.transformPoint({x, y})));
    const path = new Path2D();
    for (const ring of points) {
      for (const [i, {x, y}] of ring.entries()) i ? path.lineTo(x, y) : path.moveTo(x, y);
      path.closePath();
    }
    if (area.fill) {
      Object.assign(ctx, {fillStyle: area.color, globalAlpha: area.fill});
      ctx.fill(path, "evenodd");
      ctx.globalAlpha = 1;
    }
    strokeOutline(ctx, path, 1 / size, area.color, area.width);
    if (!area.name) continue;
    const top = points.flat().reduce((a, b) => b.y < a.y ? b : a);
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    outlinedText(ctx, area.name, top.x, top.y - 8 * size, area.color, size);
  }
  Object.assign(ctx, {textAlign: "start", textBaseline: "alphabetic"});
}

// a capture's chosen corner: a black scale bar of a round length, at most a quarter of its width, its length above it.
// `toOutput` places the capture's px, for the preview on screen
export function drawCaption(ctx, slide, width, height, downsample, {corner}, toOutput = new DOMMatrix()) {
  if (!slide.mpp || corner === "none") return;
  const size = Math.max(1, Math.max(width, height) / 1000);
  const micronsPerPx = slide.mpp * downsample;
  const microns = roundMicrons(0.25 * width * micronsPerPx);
  const barWidth = microns / micronsPerPx, barHeight = 3 * size, pad = 12 * size, textHeight = 16 * size;
  const [right, bottom] = [corner.endsWith("right"), corner.startsWith("bottom")];
  const [x, top] = [right ? width - pad : pad, bottom ? height - pad - textHeight - barHeight : pad];
  ctx.setTransform(toOutput);
  ctx.font = `600 ${13 * size}px system-ui, sans-serif`;
  ctx.textAlign = right ? "right" : "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#000";
  ctx.fillText(micronsText(microns), x, top + 0.4 * textHeight);
  const [barLeft, barTop] = [right ? x - barWidth : x, top + textHeight];
  ctx.fillRect(barLeft, barTop, barWidth, barHeight);
  // small bars across the ends
  const [tickWidth, tickHeight] = [2 * size, 3 * barHeight];
  for (const tickLeft of [barLeft, barLeft + barWidth - tickWidth]) ctx.fillRect(tickLeft, barTop + (barHeight - tickHeight) / 2, tickWidth, tickHeight);
}
