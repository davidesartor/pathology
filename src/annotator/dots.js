import {isUndoKey} from "../core/dom.js";
import {layersOf, newLayer, layerClass, layersChanged, toHex, dotClasses} from "./layers.js";

// dots: counting by hand. Each slide has one layer of them, made with its first dot; its classes count as nuclei do, in the
// layers and inside the ROIs shown. Each change is kept as the dot it removed and the dot it added, for undo
const DOT_CLASSES = [["Tumor", [230, 50, 50]], ["Lymphocyte", [50, 120, 255]], ["Other", [255, 200, 0]]];
const DOT_COLORS = [[60, 190, 90], [200, 80, 230], [255, 130, 30], [30, 210, 220], [255, 120, 180], [150, 100, 60], [180, 220, 60], [255, 255, 255]];  // for classes added
const DOT_REACH = 10;  // screen px from a dot's centre within which a click hits it

// a class merged into another since a change was made: its dots are in that one now
const liveClass = (layer, cls) => layer.classes.get(cls.name) === cls ? cls : dotClasses(layer).find(other => other.aliases.has(cls.name)) ?? cls;

// removed and added are [class, x, y], or null
function changeDots(layer, removed, added) {
  if (removed) {
    const cls = liveClass(layer, removed[0]), {centres} = cls;
    for (let i = centres.length - 2; i >= 0; i -= 2) if (centres[i] === removed[1] && centres[i + 1] === removed[2]) { centres.splice(i, 2); cls.count--; break; }
  }
  if (added) {
    const cls = liveClass(layer, added[0]);
    cls.centres.push(added[1], added[2]);
    cls.count++;
  }
  layer.saved = false;
  delete layer.inside;
  layersChanged();
}

export function dotsTool(pane) {
  const {part} = pane;
  let dotIndex = 0;  // the chosen class, by its place in the list, which keys 1-9 pick
  const placed = () => layersOf(pane.slide).find(layer => layer.dotTool);
  function dotsLayer() {
    let layer = placed();
    if (layer) return layer;
    layer = Object.assign(newLayer("Dots", pane.slide), {dotTool: true, saved: true});
    for (const [name, color] of DOT_CLASSES) layerClass(layer, name, color, true, true);
    return layer;
  }

  function dotAt(layer, x, y) {
    const reach = DOT_REACH / pane.screenScale();
    let best = null;
    for (const cls of dotClasses(layer)) if (cls.visible) {
      const {centres} = cls;
      for (let i = 0; i < centres.length; i += 2) {
        const distance = Math.hypot(centres[i] - x, centres[i + 1] - y);
        if (distance < reach && !(best?.distance < distance)) best = {cls, x: centres[i], y: centres[i + 1], distance};
      }
    }
    return best;
  }
  // on tissue a click places a dot of the chosen class; on a dot of another class it takes the chosen one; on one of the chosen class it goes
  function clickDot(x, y) {
    const layer = dotsLayer(), classes = dotClasses(layer), cls = classes[Math.min(dotIndex, classes.length - 1)];
    if (!cls) return;
    const hit = dotAt(layer, x, y), at = hit && [hit.cls, hit.x, hit.y];
    const change = !hit ? [null, [cls, Math.round(x), Math.round(y)]] : [at, hit.cls === cls ? null : [cls, hit.x, hit.y]];
    (layer.dotHistory ??= []).push(change);
    changeDots(layer, ...change);
  }
  function undoDot() {
    const layer = placed(), change = layer?.dotHistory?.pop();
    if (change) changeDots(layer, change[1], change[0]);
  }

  function chooseDotClass(index) {
    const count = placed() ? dotClasses(placed()).length : DOT_CLASSES.length;
    if (index >= count) return;
    dotIndex = index;
    renderDotClasses();
  }
  function addDotClass() {
    const name = part("dot-class-name").value.trim(), layer = dotsLayer();
    part("dot-class-name").value = "";
    if (!name) return layersChanged();
    const existing = dotClasses(layer).findIndex(cls => cls.name === name);
    if (existing >= 0) dotIndex = existing;
    else if (layer.classes.has(name)) return layersChanged();  // the name of another kind of class in the layer
    else {
      const palette = [...DOT_CLASSES.map(([, color]) => color), ...DOT_COLORS], used = new Set(dotClasses(layer).map(cls => toHex(cls.color)));
      const color = palette.find(color => !used.has(toHex(color))) ?? [Math.random() * 255, Math.random() * 255, Math.random() * 255].map(Math.round);
      layerClass(layer, name, color, true, true);
      dotIndex = dotClasses(layer).length - 1;
    }
    layersChanged();
  }

  // the classes to place dots of; before the first dot, the ones its layer will start with
  function renderDotClasses() {
    const layer = placed();
    const classes = layer ? dotClasses(layer) : DOT_CLASSES.map(([name, color]) => ({name, color}));
    dotIndex = Math.max(0, Math.min(dotIndex, classes.length - 1));
    part("dot-classes").replaceChildren(...classes.map((cls, i) => {
      const button = document.createElement("button");
      button.innerHTML = `<kbd></kbd><span class="swatch"></span><span></span>`;
      const [key, swatch, name] = button.children;
      key.textContent = i < 9 ? i + 1 : "";
      swatch.style.background = toHex(cls.color);
      name.textContent = button.title = cls.name;
      button.classList.toggle("active", i === dotIndex);
      button.addEventListener("click", () => { dotIndex = i; renderDotClasses(); });
      return button;
    }));
    part("dots-undo").disabled = !layer?.dotHistory?.length;
  }
  part("dots-undo").addEventListener("click", undoDot);
  part("add-dot-class").addEventListener("click", addDotClass);
  part("dot-class-name").addEventListener("keydown", event => {
    if (event.key === "Enter") addDotClass();
    if (event.key === "Escape") { part("dot-class-name").value = ""; part("dot-class-name").blur(); }
  });

  return {
    clicks: true,
    enter: renderDotClasses,
    refresh: renderDotClasses,  // the layers changed
    // OSD has already undone the mirroring of a click
    click(event) {
      if (!event.quick || !pane.slide) return;
      event.preventDefaultAction = true;
      const point = pane.viewer.viewport.viewerElementToImageCoordinates(event.position);
      clickDot(point.x, point.y);
    },
    key(event) {
      if (event.key === "Escape") pane.setTool(null);
      else if (isUndoKey(event)) undoDot();
      else if (/^[1-9]$/.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) chooseDotClass(Number(event.key) - 1);
      else return false;
      return true;
    },
  };
}
