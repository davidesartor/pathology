import {redraw} from "../core/state.js";
import {ringArea} from "../core/geometry.js";

// what is laid over a slide, as layers of classes: nuclei (detections, bucketed in a grid so only those on screen are stroked),
// annotations such as ROIs, and dots. This is the model; layers-ui.js lists it in the sidebar and draw-layers.js draws it
export const CELL = 2048;  // slide px per side of the grid nuclei are bucketed in, so panning strokes only what is on screen
export const OVERVIEW = 16;  // slide px per pixel of the dot map nuclei are drawn as when too many are on screen to stroke
export const MIN_DETECTION_SCALE = 0.4;  // screen px per slide px below which outlines are a few px wide: unreadable, and slow to stroke
export const MAX_CIRCLES = 200e3;  // nuclei on screen up to which, zoomed out, each is stroked as a circle; past it, a frame takes over 20 ms
export const DEFAULT_COLOR = [255, 255, 0];
export const UNCERTAIN = "uncertain class";
export const HALO_COLOR = [255, 255, 255];
export const CONFIDENCE_LEVELS = 8;  // opacity steps nuclei with class logits are drawn in, from chance to certain
export const LEAST_OPACITY = 0.15;
export const HALO_GAP = 3;  // slide px between a nucleus and its uncertainty ring
export const NOT_NUCLEUS = "not a nucleus";
export const NOT_NUCLEUS_COLOR = [140, 140, 140];
export const SELECTED_COLOR = [0, 255, 255];
export const REVIEW_SCALE = 2;  // screen px per slide px when stepping through uncertain nuclei
export const MANUAL_REVIEW = false;  // hides the uncertainty rings and sliders, and selecting and labelling nuclei, until review mode is fixed
export const WATCH_INTERVAL_MS = 5000;

export const stem = filename => filename.replace(/\.(geo)?json$/i, "");
export const isGeoJSON = name => /\.(geo)?json$/i.test(name);

// shared by the panes: the temperature nuclei's class confidence is shown at, and the margin under which they are ringed
export const uncertainty = {temperature: 0, margin: 0.3};
// the nucleus being reviewed or clicked, {layer, i, halo}: halo when reviewing, so labelling moves on to the next one
export const selection = {current: null};

// the layers changed: what lists them is brought up to date, and the panes redraw
export const layerViews = [];
export function layersChanged() {
  for (const show of layerViews) show();
  redraw();
}

export function toRGB(color) {
  if (Array.isArray(color)) return color.slice(0, 3);
  if (typeof color === "number") return [(color >> 16) & 255, (color >> 8) & 255, color & 255];  // QuPath packed ARGB
  return DEFAULT_COLOR;
}

export const unsavedLayer = layer => (layer.drawn?.length || layer.featureParts?.length || layer.dotTool) && !layer.saved || layer.labels?.size && !layer.labelsSaved;

// a slide's layers, in the order they were added: each is {name, classes, files, slide} with what its kind adds
export const layersOf = slide => slide ? slide.layers ??= [] : [];
export function newLayer(name, slide) {
  const layer = {name, classes: new Map(), files: new Set(), slide};
  layersOf(slide).push(layer);
  return layer;
}

// one dot per nucleus, OVERVIEW slide px to a pixel, so a whole slide's nuclei draw as a single image
export function newOverview({width, height}, color) {
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = [Math.ceil(width / OVERVIEW), Math.ceil(height / OVERVIEW)];
  const context = canvas.getContext("2d");
  context.fillStyle = `rgb(${color})`;
  return {canvas, context};
}

// about the smallest circle around a ring: across the longer side of its bounding box, from the box's centre; the circle itself
// for a round nucleus, near it for an oval one, and cheap enough to run once per nucleus as they load
export function enclosingCircle(ring) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < ring.length; i++) {  // indexed, not destructured, which is slower here
    const x = ring[i][0], y = ring[i][1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return {x: (minX + maxX) / 2, y: (minY + maxY) / 2, radius: Math.max(maxX - minX, maxY - minY) / 2};
}

// a nucleus as a circle in slide px, stroked when zoomed out, added to the path of the grid cell its centre is in
export function addCircle(cls, x, y, radius) {
  const key = `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
  const cell = cls.circles.get(key) ?? cls.circles.set(key, {path: new Path2D(), count: 0}).get(key);
  cell.path.moveTo(x + radius, y);
  cell.path.arc(x, y, radius, 0, 2 * Math.PI);
  cell.count++;
  return key;
}

// a detection class emptied: its outlines, circles and dot map
export function clearNuclei(cls) {
  cls.paths.clear();
  cls.overview.context.clearRect(0, 0, cls.overview.canvas.width, cls.overview.canvas.height);
  cls.circles.clear();
  cls.members?.clear();
  cls.levelPaths?.clear();
  cls.levelCircles?.clear();
}

// polygons grouped by classification, as one Path2D per class (and per grid cell for nuclei) in slide px; a class renamed
// or merged takes the features still arriving under its old names. `width` is its outline's width in screen px.
// Dots, placed by hand or loaded as points, count as nuclei do; they are kept as centres only, and `width` sets their size
export function layerClass(layer, name, color, detection, dots = false) {
  name = layer.renamed?.get(name) ?? name;
  if (!layer.classes.has(name)) layer.classes.set(name, {
    name, color, detection, dots, width: dots ? 2 : detection ? 1.5 : 3, aliases: new Set([name]), count: 0, visible: true, paths: new Map(), circles: new Map(),
    overview: detection && !dots ? newOverview(layer.slide, color) : null,
    ...dots && {centres: []},
  });
  return layer.classes.get(name);
}

export const toHex = color => `#${color.map(value => Math.round(value).toString(16).padStart(2, "0")).join("")}`;
export const fromHex = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));

// the dot map's dots repainted along with the class's colour
export function setClassColor(cls, color) {
  cls.color = color;
  if (!cls.overview) return;
  const {canvas, context} = cls.overview;
  context.globalCompositeOperation = "source-in";
  context.fillStyle = `rgb(${color})`;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.globalCompositeOperation = "source-over";
}

// a class's nuclei or outlines join another's, which keeps its own colour and width
export function mergeClass(target, source) {
  target.count += source.count;
  for (const [key, path] of source.paths) target.paths.has(key) ? target.paths.get(key).addPath(path) : target.paths.set(key, path);
  for (const [key, cell] of source.circles) {
    const into = target.circles.get(key);
    if (!into) { target.circles.set(key, cell); continue; }
    into.path.addPath(cell.path);
    into.count += cell.count;
  }
  for (const [key, members] of source.members ?? []) {
    const into = (target.members ??= new Map()).get(key);
    if (!into) { target.members.set(key, members); continue; }
    into.rings.push(...members.rings);
    into.circles.push(...members.circles);
    into.nuclei.push(...members.nuclei);
  }
  target.levelPaths?.clear();
  target.levelCircles?.clear();
  if (source.rings) target.rings = (target.rings ?? []).concat(source.rings);
  if (source.centres) target.centres = (target.centres ?? []).concat(source.centres);
  target.nuclei ??= source.nuclei;
  if (target.overview && source.overview) {
    target.overview.context.drawImage(source.overview.canvas, 0, 0);
    setClassColor(target, target.color);
  }
  for (const alias of source.aliases) target.aliases.add(alias);
}

export function addPolygon(cls, polygon) {
  for (const ring of polygon) {
    const key = cls.detection ? `${Math.floor(ring[0][0] / CELL)},${Math.floor(ring[0][1] / CELL)}` : "all";
    if (!cls.paths.has(key)) cls.paths.set(key, new Path2D());
    const path = cls.paths.get(key);
    path.moveTo(ring[0][0], ring[0][1]);
    for (let i = 1; i < ring.length; i++) path.lineTo(ring[i][0], ring[i][1]);
    path.lineTo(ring[0][0], ring[0][1]);  // not closePath(), which makes Chrome's Path2D quadratic
  }
  if (!cls.detection) (cls.rings ??= []).push(...polygon);
  if (cls.detection) {
    const exterior = polygon[0];
    const x = exterior.reduce((sum, point) => sum + point[0], 0) / exterior.length;
    const y = exterior.reduce((sum, point) => sum + point[1], 0) / exterior.length;
    cls.overview.context.fillRect(Math.floor(x / OVERVIEW), Math.floor(y / OVERVIEW), 1, 1);
    const circle = enclosingCircle(exterior);
    (cls.centres ??= []).push(x, y);
    return addCircle(cls, circle.x, circle.y, circle.radius);
  }
}

// a nucleus with class logits, kept by the cell of its circle as its outline, circle and index, to draw at the opacity of its class confidence
export function addMember(cls, key, ring, i) {
  const members = (cls.members ??= new Map()).get(key) ?? cls.members.set(key, {rings: [], circles: [], nuclei: []}).get(key);
  const flat = new Float32Array(2 * ring.length);
  for (let j = 0; j < ring.length; j++) {
    flat[2 * j] = ring[j][0];
    flat[2 * j + 1] = ring[j][1];
  }
  const circle = enclosingCircle(ring);
  members.rings.push(flat);
  members.circles.push(circle.x, circle.y, circle.radius);
  members.nuclei.push(i);
}

export function addFeatures(layer, features) {
  const start = layer.nuclei?.x.length ?? 0;
  for (const {geometry, properties} of features) {
    const classification = properties?.classification ?? {};
    const color = toRGB(classification.color ?? classification.colorRGB ?? properties?.color);
    if (["Point", "MultiPoint"].includes(geometry?.type)) {  // e.g. saved dots, or QuPath's points
      const cls = layerClass(layer, classification.name ?? "unclassified", color, true, true);
      if (!cls.dots) continue;  // named as nuclei already in the layer
      for (const [x, y] of geometry.type === "Point" ? [geometry.coordinates] : geometry.coordinates) cls.centres.push(x, y);
      cls.count = cls.centres.length / 2;
      continue;
    }
    if (!geometry || !["Polygon", "MultiPolygon"].includes(geometry.type)) continue;
    const cls = layerClass(layer, classification.name ?? "unclassified", color, properties?.objectType === "detection");
    cls.count++;
    const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;

    // nuclei with class logits are kept as centre, ring radius and logits, for their confidence and the uncertainty rings
    const logitNames = Object.keys(properties?.measurements ?? {}).filter(name => name.startsWith("logit("));
    const nuclei = cls.detection && logitNames.length ? layer.nuclei ??= {names: logitNames.map(name => name.slice(6, -1)), x: [], y: [], radius: [], logits: []} : null;
    for (const polygon of polygons) {
      const key = addPolygon(cls, polygon);
      if (nuclei) addMember(cls, key, polygon[0], nuclei.x.length);
    }
    if (!nuclei) continue;
    cls.nuclei = nuclei;
    const [x, y] = cls.centres.slice(-2);
    nuclei.x.push(x);
    nuclei.y.push(y);
    nuclei.radius.push(Math.sqrt(ringArea(polygons[0][0]) / Math.PI) + HALO_GAP);
    nuclei.logits.push(...nuclei.names.map(name => properties.measurements[`logit(${name})`]));
  }
  updateHalo(layer, start);
}

// class probabilities of nucleus i at the current temperature; at 0, all on the most likely class
export function nucleusProbs(nuclei, i) {
  const k = nuclei.names.length, temperature = uncertainty.temperature, logits = nuclei.logits.slice(i * k, (i + 1) * k);
  if (!temperature) return logits.map((_, c) => c === logits.indexOf(Math.max(...logits)) ? 1 : 0);
  const scaled = logits.map(logit => logit / temperature), top = Math.max(...scaled);
  const exps = scaled.map(value => Math.exp(value - top)), total = exps.reduce((sum, value) => sum + value, 0);
  return exps.map(value => value / total);
}

// opacity step of nucleus i at `temperature` > 0: its most likely class's probability, from chance (0) to certain (CONFIDENCE_LEVELS - 1)
export function confidenceLevel(nuclei, i, temperature) {
  const k = nuclei.names.length, logits = nuclei.logits;
  let top = -Infinity, total = 0;
  for (let c = i * k; c < (i + 1) * k; c++) top = Math.max(top, logits[c]);
  for (let c = i * k; c < (i + 1) * k; c++) total += Math.exp((logits[c] - top) / temperature);
  return Math.round((k / total - 1) / (k - 1) * (CONFIDENCE_LEVELS - 1));
}
export const levelOpacity = level => LEAST_OPACITY + (1 - LEAST_OPACITY) * level / (CONFIDENCE_LEVELS - 1);

// a cell's nuclei as one path per opacity step, of outlines or of circles, kept until the temperature or the cell changes
export function levelPaths(cls, key, temperature, circles = false) {
  const members = cls.members.get(key), cache = circles ? cls.levelCircles ??= new Map() : cls.levelPaths ??= new Map();
  const cached = cache.get(key);
  if (cached?.temperature === temperature && cached.count === members.nuclei.length) return cached.paths;
  const paths = Array.from({length: CONFIDENCE_LEVELS}, () => new Path2D());
  for (let m = 0; m < members.nuclei.length; m++) {
    const path = paths[confidenceLevel(cls.nuclei, members.nuclei[m], temperature)];
    if (circles) {
      const [x, y, radius] = members.circles.slice(3 * m, 3 * m + 3);
      path.moveTo(x + radius, y);
      path.arc(x, y, radius, 0, 2 * Math.PI);
      continue;
    }
    const ring = members.rings[m];
    path.moveTo(ring[0], ring[1]);
    for (let j = 2; j < ring.length; j += 2) path.lineTo(ring[j], ring[j + 1]);
    path.lineTo(ring[0], ring[1]);
  }
  cache.set(key, {temperature, count: members.nuclei.length, paths});
  return paths;
}

// ring the nuclei from index `from` on whose top two class probabilities are closer than the margin; from 0 rebuilds the rings
export function updateHalo(layer, from = 0) {
  const nuclei = layer.nuclei;
  if (!nuclei || !MANUAL_REVIEW) return;
  const halo = layerClass(layer, UNCERTAIN, HALO_COLOR, true);
  halo.halo = true;
  if (!from) {
    clearNuclei(halo);
    [halo.count, halo.review, halo.next] = [0, [], 0];
  }
  const marginBelow = uncertainty.margin;
  for (let i = from; i < nuclei.x.length; i++) {
    const [top, second = 0] = nucleusProbs(nuclei, i).sort((a, b) => b - a);
    if (top - second >= marginBelow) continue;
    const [x, y, radius] = [nuclei.x[i], nuclei.y[i], nuclei.radius[i]];
    const key = `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;
    if (!halo.paths.has(key)) halo.paths.set(key, new Path2D());
    halo.paths.get(key).moveTo(x + radius, y);
    halo.paths.get(key).arc(x, y, radius, 0, 2 * Math.PI);
    halo.overview.context.fillRect(Math.floor(x / OVERVIEW), Math.floor(y / OVERVIEW), 1, 1);
    addCircle(halo, x, y, radius);
    halo.count++;
    halo.review.push({i, margin: top - second});
  }
  halo.sorted = false;
}

export const labelColor = (layer, label) => label === NOT_NUCLEUS ? NOT_NUCLEUS_COLOR : [...layer.classes.values()].find(cls => cls.aliases.has(label))?.color ?? DEFAULT_COLOR;
export const dotClasses = layer => [...layer.classes.values()].filter(cls => cls.dots);
export const dotRadius = cls => 2 * cls.width + 1;  // screen px
