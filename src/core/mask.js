import {ringBox, ringArea, boxesMeet, ringsPath} from "./geometry.js";

// painting: a stroke is laid, as a mask, over the rings near it, and the mask is traced back to rings; finer brushes trace finer
const BRUSH_CELLS = 6;  // mask px per brush radius
const MASK_SIDE = 4000;  // most mask px per side, within iOS's canvas limit

// each group's rings that meet `box` (grown until no more do, so holes come with their regions) are filled even-odd into a mask,
// one group over another, `stroke` is laid on it, and the mask is traced back to rings; the other rings are kept as they are.
// Null if the stroke changes nothing, e.g. erasing within a hole
export function remask(groups, box, minCell, stroke = null) {
  let [x0, y0, x1, y1] = box;
  const rings = groups.flatMap((rings, group) => rings.map(ring => ({ring, group, box: ringBox(ring)}))), taken = new Set();
  for (let grew = true; grew;) {
    grew = false;
    for (const item of rings) {
      if (taken.has(item) || !boxesMeet(item.box, [x0, y0, x1, y1])) continue;
      taken.add(item);
      grew = true;
      [x0, y0, x1, y1] = [Math.min(x0, item.box[0]), Math.min(y0, item.box[1]), Math.max(x1, item.box[2]), Math.max(y1, item.box[3])];
    }
  }

  // the mask, with two blank px all round so every traced ring closes
  const cell = Math.max(1, minCell, (x1 - x0) / (MASK_SIDE - 4), (y1 - y0) / (MASK_SIDE - 4));
  const left = x0 - 2 * cell, top = y0 - 2 * cell;
  const width = Math.ceil((x1 - x0) / cell) + 4, height = Math.ceil((y1 - y0) / cell) + 4;
  const ctx = Object.assign(document.createElement("canvas"), {width, height}).getContext("2d", {willReadFrequently: true});
  ctx.setTransform(1 / cell, 0, 0, 1 / cell, -left / cell, -top / cell);
  for (const group of groups.keys()) ctx.fill(ringsPath([...taken].filter(item => item.group === group).map(item => item.ring)), "evenodd");
  const before = stroke && ctx.getImageData(0, 0, width, height).data;
  if (stroke) layStroke(ctx, stroke);
  const data = ctx.getImageData(0, 0, width, height).data;
  if (stroke && !maskChanged(before, data)) return null;

  // traced rings back in slide px, mask px values standing at their centres; specks under a few mask px are dropped
  const traced = traceMask(data, width, height)
    .filter(ring => ringArea(ring) >= 2)
    .map(ring => simplifyRing(ring, 0.4).map(([x, y]) => [Math.round(left + (x + 0.5) * cell), Math.round(top + (y + 0.5) * cell)]))
    .filter(ring => ring.length >= 4);
  return [...rings.filter(item => !taken.has(item)).map(item => item.ring), ...(stroke ? keepUntouched(traced, [...taken].map(item => item.ring), stroke, cell) : traced)];
}

// a brush stroke {points, radius, erase} in slide px, laid on a mask
export function layStroke(ctx, {points, radius, erase}) {
  ctx.globalCompositeOperation = erase ? "destination-out" : "source-over";
  ctx.beginPath();
  if (points.length === 1) {
    ctx.arc(...points[0], radius, 0, 2 * Math.PI);
    ctx.fill();
  } else {
    for (const point of points) ctx.lineTo(...point);
    Object.assign(ctx, {lineWidth: 2 * radius, lineCap: "round", lineJoin: "round"});
    ctx.stroke();
  }
}

// whether any mask px crossed half opacity, which is where rings are traced
export function maskChanged(before, after) {
  for (let i = 3; i < after.length; i += 4) if ((before[i] >= 128) !== (after[i] >= 128)) return true;
  return false;
}

// the distance from `point` to a brush stroke's centre line
function strokeDistance(points, [x, y]) {
  let nearest = Infinity;
  for (const [i, [ax, ay]] of points.entries()) {
    const [bx, by] = points[i + 1] ?? points[i], dx = bx - ax, dy = by - ay;
    const t = dx || dy ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))) : 0;
    nearest = Math.min(nearest, Math.hypot(x - ax - t * dx, y - ay - t * dy));
  }
  return nearest;
}

// a traced ring the stroke stayed clear of retraces a ring it left alone, which is kept as it was:
// traced again on every stroke, a ring would drift, and shrink, by up to a mask px each time
export function keepUntouched(traced, rings, {points, radius}, cell) {
  const reach = radius + 2 * cell, slack = 2 * cell + 1, left = rings.map(ring => ({ring, box: ringBox(ring)}));
  return traced.map(ring => {
    if (ring.some(point => strokeDistance(points, point) <= reach)) return ring;
    const box = ringBox(ring), same = left.findIndex(item => item.box.every((value, i) => Math.abs(value - box[i]) <= slack));
    return same < 0 ? ring : left.splice(same, 1)[0].ring;
  });
}

// a brush stroke {points, radius, erase} in slide px, laid on `rings`; the same rings if it changes none of them
export function strokeRings(rings, stroke) {
  const [x0, y0, x1, y1] = ringBox(stroke.points), radius = stroke.radius;
  return remask([rings], [x0 - radius, y0 - radius, x1 + radius, y1 + radius], radius / BRUSH_CELLS, stroke) ?? rings;
}

// the union of two highlights' rings; rings apart from the other highlight's are kept as they are
export function joinRings(a, b) {
  const [a0, b0, a1, b1] = ringBox(a.flat()), [c0, d0, c1, d1] = ringBox(b.flat());
  const overlap = [Math.max(a0, c0), Math.max(b0, d0), Math.min(a1, c1), Math.min(b1, d1)];
  return overlap[0] > overlap[2] || overlap[1] > overlap[3] ? [...a, ...b] : remask([a, b], overlap, 0);
}

// whether a brush stroke falls on an area, or within its radius of the area's edge
const probe = new OffscreenCanvas(1, 1).getContext("2d");
export function strokeTouches(rings, {points, radius}) {
  const path = ringsPath(rings);
  probe.lineWidth = 2 * radius;
  return points.some(([x, y]) => probe.isPointInPath(path, x, y, "evenodd") || probe.isPointInStroke(path, x, y));
}

// marching squares at half opacity: rings in mask px around the opaque parts, each edge placed between px by their opacity
const MARCHING = {1: ["LB"], 2: ["BR"], 3: ["LR"], 4: ["RT"], 6: ["BT"], 7: ["LT"], 8: ["TL"], 9: ["TB"], 11: ["TR"], 12: ["RL"], 13: ["RB"], 14: ["BL"]};
export function traceMask(data, width, height) {
  const value = (x, y) => data[4 * (y * width + x) + 3];
  const next = new Map(), position = new Map();
  // a crossed edge's key: even for the edge from px (x, y) to its right, odd for the one down from it
  const crossing = (x, y, down) => {
    const key = 2 * (y * width + x) + down;
    if (!position.has(key)) {
      const a = value(x, y), t = (128 - a) / ((down ? value(x, y + 1) : value(x + 1, y)) - a);
      position.set(key, down ? [x, y + t] : [x + t, y]);
    }
    return key;
  };
  for (let y = 0; y < height - 1; y++) {
    for (let x = 0; x < width - 1; x++) {
      const tl = value(x, y), tr = value(x + 1, y), br = value(x + 1, y + 1), bl = value(x, y + 1);
      const index = (tl >= 128) << 3 | (tr >= 128) << 2 | (br >= 128) << 1 | (bl >= 128);
      if (index === 0 || index === 15) continue;
      // segments run with the opaque side on their right; at a saddle the middle's opacity decides which corners join
      const joined = tl + tr + br + bl >= 512;
      const segments = index === 5 ? (joined ? ["LT", "RB"] : ["LB", "RT"]) : index === 10 ? (joined ? ["TR", "BL"] : ["TL", "BR"]) : MARCHING[index];
      const edge = {T: () => crossing(x, y, 0), B: () => crossing(x, y + 1, 0), L: () => crossing(x, y, 1), R: () => crossing(x + 1, y, 1)};
      for (const [from, to] of segments) next.set(edge[from](), edge[to]());
    }
  }
  const rings = [];
  for (const start of next.keys()) {
    const ring = [];
    for (let key = start; next.has(key);) {
      ring.push(position.get(key));
      const to = next.get(key);
      next.delete(key);
      key = to;
    }
    if (ring.length) rings.push(ring);
  }
  return rings;
}

// Douglas–Peucker on a ring, split at its point farthest from the first; returns it closed
export function simplifyRing(ring, tolerance) {
  const points = [...ring, ring[0]], keep = new Uint8Array(points.length);
  const far = ring.reduce((best, point, i) => Math.hypot(point[0] - ring[0][0], point[1] - ring[0][1]) > Math.hypot(ring[best][0] - ring[0][0], ring[best][1] - ring[0][1]) ? i : best, 0);
  keep[0] = keep[far] = keep[points.length - 1] = 1;
  for (const stack = [[0, far], [far, points.length - 1]]; stack.length;) {
    const [i, j] = stack.pop(), [ax, ay] = points[i], [bx, by] = points[j], length = Math.hypot(bx - ax, by - ay);
    let farthest = -1, most = tolerance;
    for (let k = i + 1; k < j; k++) {
      const [px, py] = points[k];
      const distance = length ? Math.abs((bx - ax) * (ay - py) - (ax - px) * (by - ay)) / length : Math.hypot(px - ax, py - ay);
      if (distance > most) [farthest, most] = [k, distance];
    }
    if (farthest < 0) continue;
    keep[farthest] = 1;
    stack.push([i, farthest], [farthest, j]);
  }
  return points.filter((point, i) => keep[i]);
}
