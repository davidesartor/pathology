import {slides, panes, app, redraw} from "../core/state.js";
import {swatchButton} from "../core/areas.js";
import {MANUAL_REVIEW, layersOf, layerViews, layersChanged, uncertainty, selection, toHex, fromHex, setClassColor, mergeClass, updateHalo, dotClasses, dotRadius} from "./layers.js";
import {insideCounts, lymphocyteStats, statsNote, regionTable} from "./regions.js";
import {saveGeoJSON, featureCollection} from "./geojson.js";
import {reviewButton, labelChoices, saveLabels} from "./review.js";

// each pane's layers in its section of the sidebar: a heading per layer, then its classes with their counts,
// shown or hidden with their checkbox and edited under their swatch
let editingClass = null;  // the class whose colour, line width, name and merging show under it

// a class renamed, or merged into the class of the layer that already has the name
function renameClass(layer, cls, name) {
  const target = layer.classes.get(name);
  if (name && name !== cls.name && !(target && (target.halo || target.detection !== cls.detection || target.dots !== cls.dots))) {
    layer.renamed ??= new Map();
    for (const alias of cls.aliases) layer.renamed.set(alias, name);
    const entries = [...layer.classes].filter(([, other]) => !(target && other === cls)).map(([key, other]) => other === cls ? [name, cls] : [key, other]);
    if (target) mergeClass(target, cls);
    else cls.name = name;
    layer.classes.clear();
    for (const [key, other] of entries) layer.classes.set(key, other);
    delete layer.inside;
    if (editingClass === cls) editingClass = target ?? cls;
  }
  layersChanged();
}

// a layer taken off its slide; a detection run filling it stops, or leaves the queue
export function removeLayer(layer) {
  if (selection.current?.layer === layer) selection.current = null;
  layer.cancel?.();
  layer.removed = true;
  const owner = layersOf(layer.slide);
  if (owner.includes(layer)) owner.splice(owner.indexOf(layer), 1);
  panes.forEach(pane => pane.renderTabs());
}

// one MultiPoint per class, as QuPath saves its points
async function saveDots(layer) {
  const features = dotClasses(layer).filter(cls => cls.count).map(cls => ({
    type: "Feature",
    geometry: {type: "MultiPoint", coordinates: Array.from({length: cls.count}, (_, i) => [cls.centres[2 * i], cls.centres[2 * i + 1]])},
    properties: {objectType: "annotation", classification: {name: cls.name, color: cls.color}},
  }));
  if (await saveGeoJSON(`${layer.slide.name}_dots.geojson`, featureCollection(features))) layer.saved = true;
  layersChanged();
}
// detected nuclei, as the text of the features each block gave
async function saveNuclei(layer) {
  const parts = layer.featureParts.flatMap((part, i) => i ? [",", part] : [part]);
  if (await saveGeoJSON(layer.fileName, ['{"type": "FeatureCollection", "features": [', ...parts, "]}"]) && !layer.running) layer.saved = true;
  layersChanged();
}

function renderLayers(pane) {
  const list = pane.part("layers"), layers = layersOf(pane.slide);
  list.replaceChildren();
  for (const layer of layers) {
    const heading = document.createElement("h4");
    heading.innerHTML = `<span></span><button title="save these nuclei as a GeoJSON file (QuPath detections)">⤓</button><button title="remove layer">×</button>`;
    const [title, saveButton, removeButton] = heading.children;
    title.textContent = heading.title = layer.watched ? `${layer.name} (${layer.files.size} files, live)` : layer.running ? `${layer.name} (running)` : layer.queued ? `${layer.name} (queued)`
      : (layer.drawn || layer.featureParts || layer.dotTool) && !layer.saved ? `${layer.name} (not saved)` : layer.name;
    saveButton.hidden = !(layer.featureParts || layer.dotTool) || layer.queued;
    if (layer.dotTool) saveButton.title = "save these dots as a GeoJSON file (QuPath point annotations)";
    saveButton.addEventListener("click", () => layer.dotTool ? saveDots(layer) : saveNuclei(layer));
    removeButton.addEventListener("click", () => {
      if (layer.running && !confirm("Stop detecting nuclei and discard them?")) return;
      if (!layer.running && !layer.queued && layer.featureParts && !layer.saved && !confirm("Discard these nuclei? They are not saved.")) return;
      if (layer.drawn && !layer.saved && !confirm("Discard the ROIs drawn on this slide? They are not saved.")) return;
      if (layer.dotTool && !layer.saved && !confirm("Discard the dots placed on this slide? They are not saved.")) return;
      if (layer.labels?.size && !layer.labelsSaved && !confirm("Discard the nuclei labelled in this layer? They are not saved.")) return;
      removeLayer(layer);
      layersChanged();
    });
    list.append(heading);
    const {counts, inROI, areaMm2, byRegion} = insideCounts(layer);
    for (const cls of [...layer.classes.values()].sort((a, b) => !!a.halo - !!b.halo)) {
      const label = document.createElement("label");
      label.innerHTML = `<input type="checkbox"><span></span><span class="count">${(counts.get(cls) ?? cls.count).toLocaleString()}</span>`;
      const swatch = swatchButton("colour, line width, name, and merging into another class");
      label.children[0].after(swatch);
      const [checkbox, , name, count] = label.children;
      checkbox.checked = cls.visible;
      checkbox.addEventListener("change", () => { cls.visible = checkbox.checked; cls.detection ? redraw() : layersChanged(); });
      swatch.style.background = toHex(cls.color);
      name.textContent = cls.name;
      if (inROI && counts.has(cls)) count.title = `inside the ROIs shown, of ${cls.count.toLocaleString()} in all`;
      swatch.disabled = layer.running || layer.queued;
      swatch.classList.toggle("active", editingClass === cls);
      swatch.addEventListener("click", event => { event.preventDefault(); editingClass = editingClass === cls ? null : cls; layersChanged(); });
      list.append(label);
      if (editingClass === cls && !swatch.disabled) list.append(classEditor(layer, cls, swatch));
      if (cls.halo && MANUAL_REVIEW) list.append(reviewButton(layer, cls));
    }
    if (selection.current?.layer === layer) list.append(...labelChoices(layer, selection.current.i));
    if (layer.labels?.size) {
      const save = document.createElement("button");
      save.className = "review";
      save.textContent = `save ${layer.labels.size.toLocaleString()} labelled nuclei${layer.labelsSaved ? "" : " (not saved)"}`;
      save.title = "the nuclei labelled by hand, as points with the label, the predicted class and the class logits";
      save.addEventListener("click", () => saveLabels(layer));
      list.append(save);
    }
    const stats = lymphocyteStats(counts, areaMm2);
    if (stats) list.append(statsNote(stats, inROI));
    if (byRegion.length > 1 && counts.size) list.append(regionTable(byRegion));
  }
  pane.part("drop-hint").hidden = layers.length > 0;
  pane.part("uncertainty").hidden = !layers.some(layer => layer.nuclei);
  pane.part("save-roi").disabled = !layers.some(layer => layer.drawn?.length);
  pane.tool?.refresh?.();
}
layerViews.push(() => panes.forEach(renderLayers));

// a class's colour and line width, and unless it is drawn or the uncertainty rings, its name and the class to merge it into
function classEditor(layer, cls, swatch) {
  const editor = document.createElement("div");
  editor.className = "class-edit";
  editor.innerHTML = cls.dots ? `<label>colour <input type="color"></label><label title="the dots' size on screen">size <input type="range" min="0.5" max="6" step="0.5"><span class="count"></span></label>`
    : `<label>colour <input type="color"></label><label title="the outlines' width on screen">width <input type="range" min="0.5" max="6" step="0.5"><span class="count"></span></label>`;
  const [color, width] = editor.querySelectorAll("input"), widthValue = editor.querySelector(".count");
  color.value = toHex(cls.color);
  color.addEventListener("input", () => { setClassColor(cls, fromHex(color.value)); swatch.style.background = color.value; redraw(); });
  color.addEventListener("change", layersChanged);
  const showWidth = () => { width.value = cls.width; widthValue.textContent = cls.dots ? `${2 * dotRadius(cls)} px` : `${cls.width} px`; };
  width.addEventListener("input", () => { cls.width = Number(width.value); showWidth(); redraw(); });
  showWidth();
  if (cls.halo) return editor;
  if (!cls.dots) {
    editor.insertAdjacentHTML("beforeend", `<label title="shade the inside, as well as the outline">fill <input type="range" min="0" max="0.8" step="0.1"><span class="count"></span></label>`);
    const [fill, fillValue] = editor.lastChild.querySelectorAll("input, .count");
    const showFill = () => { fill.value = cls.fill ?? 0; fillValue.textContent = `${Math.round(100 * fill.value)}%`; };
    fill.addEventListener("input", () => { cls.fill = Number(fill.value); showFill(); redraw(); });
    showFill();
  }
  if (layer.drawn) return editor;

  const name = Object.assign(document.createElement("input"), {type: "text", value: cls.name, spellcheck: false, title: "rename the class; the name of another class merges the two"});
  name.addEventListener("change", () => renameClass(layer, cls, name.value.trim()));
  name.addEventListener("keydown", event => {
    if (event.key === "Escape") name.value = cls.name;
    if (event.key === "Enter" || event.key === "Escape") name.blur();
  });
  const others = [...layer.classes.values()].filter(other => other !== cls && !other.halo && other.detection === cls.detection && other.dots === cls.dots);
  const merge = document.createElement("select");
  merge.title = "join this class's nuclei to another class, which keeps its name and colour";
  merge.append(new Option("Merge into…", ""), ...others.map(other => new Option(other.name, other.name)));
  merge.disabled = !others.length;
  merge.addEventListener("change", () => renameClass(layer, cls, merge.value));
  editor.append(name, merge);
  return editor;
}

// the uncertainty sliders are in each pane's section, and set the same two values
const SLIDERS = ["temperature", "margin"];
function showSliders() {
  for (const pane of panes) for (const name of SLIDERS) {
    pane.part(name).value = uncertainty[name];
    pane.part(`${name}-value`).textContent = uncertainty[name].toFixed(2);
  }
}
export function wireLayers(pane) {
  pane.part("margin").parentElement.hidden = !MANUAL_REVIEW;
  for (const name of SLIDERS) pane.part(name).addEventListener("input", () => {
    uncertainty[name] = Number(pane.part(name).value);
    showSliders();
    for (const layer of slides.flatMap(layersOf)) { updateHalo(layer); if (layer.preview) updateHalo(layer.preview); }
    layersChanged();
  });
  if (pane.index === panes.length - 1) showSliders();
}
// the layer and ROI buttons show once the pane has a slide to add to
export function showLayerControls(pane) {
  pane.part("layer-buttons").hidden = pane.part("roi-buttons").hidden = !pane.slide;
}
