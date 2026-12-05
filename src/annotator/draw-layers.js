import {IMAGE_PIECE} from "../core/capture.js";
import {outlinedText} from "../core/draw.js";
import {CELL, OVERVIEW, MIN_DETECTION_SCALE, MAX_CIRCLES, HALO_GAP, SELECTED_COLOR, uncertainty, selection, levelPaths, levelOpacity, labelColor, dotRadius} from "./layers.js";
import {shownRegions, regionList} from "./regions.js";

// drawing layers over a slide, on a pane or in a capture
export function* visibleCells(topLeft, bottomRight) {
  for (let cy = Math.floor(topLeft.y / CELL) - 1; cy <= Math.floor(bottomRight.y / CELL); cy++)
    for (let cx = Math.floor(topLeft.x / CELL) - 1; cx <= Math.floor(bottomRight.x / CELL); cx++) yield `${cx},${cy}`;
}

export function* visiblePaths(cls, topLeft, bottomRight, circles = false) {
  if (!cls.detection) return yield* cls.paths.values();
  for (const key of visibleCells(topLeft, bottomRight)) {
    const path = circles ? cls.circles.get(key)?.path : cls.paths.get(key);
    if (path) yield path;
  }
}

// with two or more regions shown, each one's number above its topmost corner, matching the columns of the per-ROI table
export function drawRegionNumbers(ctx, layerList, toOutput, size) {
  const regions = regionList(shownRegions(layerList));
  if (regions.length < 2) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.lineJoin = "round";
  Object.assign(ctx, {font: `600 ${14 * size}px system-ui, sans-serif`, textAlign: "center", textBaseline: "bottom"});
  for (const {ring, number} of regions) {
    const top = ring.map(([x, y]) => toOutput.transformPoint({x, y})).reduce((best, point) => point.y < best.y ? point : best);
    outlinedText(ctx, String(number), top.x, top.y - 5 * size, "white", size);
  }
  Object.assign(ctx, {textAlign: "start", textBaseline: "alphabetic"});
}


// the layers over a capture, as on screen at `scale` screen px per slide px, drawn piece by piece so masking nuclei
// to the regions needs only a piece-sized scratch canvas
export function drawCaptureLayers(context, captureLayers, toImagePx, scale) {
  const {width, height} = context.canvas, back = toImagePx.inverse();
  const piece = {ctx: document.createElement("canvas").getContext("2d")};
  [piece.ctx.canvas.width, piece.ctx.canvas.height] = [Math.min(width, IMAGE_PIECE), Math.min(height, IMAGE_PIECE)];
  for (let y = 0; y < height; y += IMAGE_PIECE) {
    for (let x = 0; x < width; x += IMAGE_PIECE) {
      piece.ctx.setTransform(1, 0, 0, 1, 0, 0);
      piece.ctx.clearRect(0, 0, piece.ctx.canvas.width, piece.ctx.canvas.height);
      piece.ctx.setTransform(new DOMMatrix().translateSelf(-x, -y).multiplySelf(toImagePx));
      const corners = [[x, y], [x + IMAGE_PIECE, y], [x, y + IMAGE_PIECE], [x + IMAGE_PIECE, y + IMAGE_PIECE]].map(([px, py]) => back.transformPoint({x: px, y: py}));
      const xs = corners.map(point => point.x), ys = corners.map(point => point.y);
      drawLayers(piece, captureLayers, scale, {x: Math.min(...xs), y: Math.min(...ys)}, {x: Math.max(...xs), y: Math.max(...ys)});
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.drawImage(piece.ctx.canvas, x, y);
    }
  }
}

// a cleared canvas the size of the pane's overlay, with its transform, for drawing before compositing
export function paneScratch(pane, name) {
  const {ctx} = pane, scratch = pane[name] ??= document.createElement("canvas").getContext("2d");
  if (scratch.canvas.width !== ctx.canvas.width || scratch.canvas.height !== ctx.canvas.height) [scratch.canvas.width, scratch.canvas.height] = [ctx.canvas.width, ctx.canvas.height];
  scratch.setTransform(1, 0, 0, 1, 0, 0);
  scratch.clearRect(0, 0, scratch.canvas.width, scratch.canvas.height);
  scratch.setTransform(ctx.getTransform());
  scratch.lineJoin = ctx.lineJoin;
  scratch.imageSmoothingEnabled = ctx.imageSmoothingEnabled;
  return scratch;
}

// the nuclei masked to the regions, painted shallowest first so exclusion zones cut holes as in the counts
export function composeNuclei(pane, nucleiCtx, rings, depths) {
  const {ctx} = pane, mask = paneScratch(pane, "maskCtx");
  for (const i of [...rings.keys()].sort((a, b) => depths[a] - depths[b])) {
    const path = new Path2D();
    path.moveTo(...rings[i][0]);
    for (const point of rings[i]) path.lineTo(...point);
    mask.globalCompositeOperation = depths[i] % 2 ? "destination-out" : "source-over";
    mask.fill(path);
  }
  mask.globalCompositeOperation = "source-over";
  nucleiCtx.setTransform(1, 0, 0, 1, 0, 0);
  nucleiCtx.globalCompositeOperation = "destination-in";
  nucleiCtx.drawImage(mask.canvas, 0, 0);
  nucleiCtx.globalCompositeOperation = "source-over";
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(nucleiCtx.canvas, 0, 0);
  ctx.restore();
}

// sets their line widths and whether nuclei show as outlines, and only nuclei in the slide px box topLeft-bottomRight are stroked
export function drawLayers(target, layerList, scale, topLeft, bottomRight) {
  const {ctx} = target;
  ctx.lineJoin = "round";

  // annotations such as ROIs go last, with a dark halo, so nuclei never hide them
  const previewClasses = layer => [...layer.preview?.classes.values() ?? []].filter(cls => layer.classes.get(cls.name)?.visible ?? true);
  const visibleClasses = layerList.flatMap(layer => [...layer.classes.values(), ...previewClasses(layer)]).filter(cls => cls.visible);

  // zoomed out, nuclei are stroked as circles; with too many on screen to stroke smoothly, drawn as their dot maps. A capture strokes them all
  const nucleiTooSmall = scale < MIN_DETECTION_SCALE;
  let circlesOnScreen = 0;
  if (nucleiTooSmall && target.viewer) for (const cls of visibleClasses) if (cls.detection)
    for (const key of visibleCells(topLeft, bottomRight)) circlesOnScreen += cls.circles.get(key)?.count ?? 0;
  const dotMap = circlesOnScreen > MAX_CIRCLES;
  // halos go under the class outlines, but over the class circles so uncertain areas show when zoomed out
  const order = cls => !cls.detection ? 3 : cls.halo ? (nucleiTooSmall ? 2 : 0) : 1;
  // with regions shown, nuclei are drawn offscreen first, then kept only inside the regions
  const {rings, depths} = shownRegions(layerList);
  const nucleiCtx = rings.length ? paneScratch(target, "nucleiCtx") : ctx;
  const sorted = visibleClasses.sort((a, b) => order(a) - order(b));
  for (const cls of sorted.filter(cls => cls.detection && !cls.dots)) {
    if (dotMap) {
      const {canvas} = cls.overview;
      nucleiCtx.drawImage(canvas, 0, 0, canvas.width * OVERVIEW, canvas.height * OVERVIEW);
      continue;
    }
    nucleiCtx.strokeStyle = nucleiCtx.fillStyle = `rgb(${cls.color})`;
    nucleiCtx.lineWidth = cls.width / scale;
    // each nucleus shaded at the class's fill under its outline, both faded by its confidence level
    const outline = (path, opacity = 1) => {
      if (cls.fill) {
        nucleiCtx.globalAlpha = opacity * cls.fill;
        nucleiCtx.fill(path);
      }
      nucleiCtx.globalAlpha = opacity;
      nucleiCtx.stroke(path);
    };
    const {temperature} = uncertainty;
    if (!temperature || !cls.members)
      for (const path of visiblePaths(cls, topLeft, bottomRight, nucleiTooSmall)) outline(path);
    else for (const key of visibleCells(topLeft, bottomRight)) if (cls.members.has(key))
      levelPaths(cls, key, temperature, nucleiTooSmall).forEach((path, level) => outline(path, levelOpacity(level)));
    nucleiCtx.globalAlpha = 1;
  }
  if (rings.length) composeNuclei(target, nucleiCtx, rings, depths);
  for (const cls of sorted.filter(cls => !cls.detection)) {
    if (cls.fill) {
      Object.assign(ctx, {fillStyle: `rgb(${cls.color})`, globalAlpha: cls.fill});
      for (const path of cls.paths.values()) ctx.fill(path, "evenodd");
      ctx.globalAlpha = 1;
    }
    ctx.strokeStyle = "rgba(0, 0, 0, 0.7)";
    ctx.lineWidth = (cls.width + 3) / scale;
    for (const path of cls.paths.values()) ctx.stroke(path);
    ctx.strokeStyle = `rgb(${cls.color})`;
    ctx.lineWidth = cls.width / scale;
    for (const path of cls.paths.values()) ctx.stroke(path);
  }
  // dots on top, the same size on screen at any zoom, and shown outside the ROIs too, though counted only inside them
  for (const cls of sorted.filter(cls => cls.dots)) {
    const radius = dotRadius(cls) / scale, {centres} = cls, path = new Path2D();
    for (let i = 0; i < centres.length; i += 2) {
      const x = centres[i], y = centres[i + 1];
      if (x < topLeft.x - radius || x > bottomRight.x + radius || y < topLeft.y - radius || y > bottomRight.y + radius) continue;
      path.moveTo(x + radius, y);
      path.arc(x, y, radius, 0, 2 * Math.PI);
    }
    Object.assign(ctx, {fillStyle: `rgb(${cls.color})`, strokeStyle: "rgba(0, 0, 0, 0.75)", lineWidth: 1.5 / scale});
    ctx.fill(path);
    ctx.stroke(path);
  }
  if (!nucleiTooSmall) {
    const inView = (x, y) => x > topLeft.x - 50 && x < bottomRight.x + 50 && y > topLeft.y - 50 && y < bottomRight.y + 50;
    for (const layer of layerList) for (const [i, label] of layer.labels ?? []) {
      const x = layer.nuclei.x[i], y = layer.nuclei.y[i], radius = layer.nuclei.radius[i] - HALO_GAP;
      if (!inView(x, y)) continue;
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, 2 * Math.PI);
      ctx.fillStyle = `rgba(${labelColor(layer, label)}, 0.45)`;
      ctx.fill();
      ctx.strokeStyle = `rgb(${labelColor(layer, label)})`;
      ctx.lineWidth = 2.5 / scale;
      ctx.stroke();
    }
  }
  const selected = selection.current;
  if (selected && layerList.includes(selected.layer)) {
    const {nuclei} = selected.layer, i = selected.i;
    ctx.beginPath();
    ctx.arc(nuclei.x[i], nuclei.y[i], nuclei.radius[i] + 3, 0, 2 * Math.PI);
    ctx.setLineDash([5 / scale, 3 / scale]);
    ctx.strokeStyle = `rgb(${SELECTED_COLOR})`;
    ctx.lineWidth = 2.5 / scale;
    ctx.stroke();
    ctx.setLineDash([]);
  }
}
