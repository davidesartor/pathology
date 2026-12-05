import {panes, panesShowing} from "../core/state.js";
import {MANUAL_REVIEW, MIN_DETECTION_SCALE, HALO_GAP, NOT_NUCLEUS, REVIEW_SCALE, selection, layersOf, layersChanged, nucleusProbs, labelColor} from "./layers.js";
import {saveGeoJSON, featureCollection} from "./geojson.js";

// reviewing nuclei by hand: the uncertain ones are stepped through, least confident first, or any is clicked, and the class
// buttons (keys 1-9, 0 for not a nucleus) label it. Off (MANUAL_REVIEW) until review mode is fixed

export function reviewButton(layer, halo) {
  const button = document.createElement("button");
  button.className = "review";
  button.textContent = halo.next ? `next uncertain (${halo.next} of ${halo.review.length} seen)` : "review, least confident first";
  button.disabled = !halo.review.length;
  button.addEventListener("click", () => reviewNext(layer, halo));
  return button;
}

// centre the pane showing the layer's slide on the next ringed nucleus not labelled yet, least confident first, and select it
function reviewNext(layer, halo) {
  if (!halo.sorted) { halo.review.sort((a, b) => a.margin - b.margin); halo.sorted = true; }
  const viewer = panesShowing(layer.slide)[0]?.viewer;
  for (let tries = 0; viewer && tries < halo.review.length; tries++) {
    const {i} = halo.review[halo.next++ % halo.review.length];
    if (layer.labels?.has(i)) continue;
    halo.visible = true;
    viewer.viewport.zoomTo(viewer.viewport.imageToViewportZoom(REVIEW_SCALE));
    viewer.viewport.panTo(viewer.viewport.imageToViewportCoordinates(layer.nuclei.x[i], layer.nuclei.y[i]));
    return select(layer, i, halo);
  }
  select(null);
}

function select(layer, i, halo = null) {
  selection.current = layer ? {layer, i, halo} : null;
  layersChanged();
  for (const pane of panes) pane.part("layers").querySelector(".choices")?.scrollIntoView({block: "nearest"});
}
function labelNucleus(label) {
  const {layer, i, halo} = selection.current;
  (layer.labels ??= new Map()).set(i, label);
  layer.labelsSaved = false;
  if (halo) reviewNext(layer, halo);
  else select(null);
}
function skipNucleus() {
  const selected = selection.current;
  if (selected?.halo) reviewNext(selected.layer, selected.halo);
  else select(null);
}

// the selected nucleus's class probabilities, and a button per class to label it with
export function labelChoices(layer, i) {
  const nuclei = layer.nuclei, probs = nucleusProbs(nuclei, i), label = layer.labels?.get(i);
  const note = document.createElement("p");
  note.className = "note";
  note.textContent = nuclei.names.map((name, k) => [name, probs[k]]).sort((a, b) => b[1] - a[1]).map(([name, p]) => `${name} ${p.toFixed(2)}`).join(" · ")
    + (label ? `. Labelled ${label}.` : "");
  const choices = document.createElement("div");
  choices.className = "choices";
  for (const [k, name] of [...nuclei.names, NOT_NUCLEUS].entries()) {
    const button = document.createElement("button");
    button.innerHTML = `<kbd></kbd><span class="swatch" style="background: rgb(${labelColor(layer, name)})"></span><span></span>`;
    button.children[0].textContent = k < nuclei.names.length ? k + 1 : 0;
    button.children[2].textContent = button.title = name;
    if (name === label) button.classList.add("active");
    button.addEventListener("click", () => labelNucleus(name));
    choices.append(button);
  }
  const skip = document.createElement("button");
  skip.innerHTML = `<kbd>␣</kbd><span>${selection.current.halo ? "skip" : "done"}</span>`;
  skip.addEventListener("click", skipNucleus);
  choices.append(skip);
  return [note, choices];
}

// the labelled nuclei as points with their label, the predicted class and the class logits, for training and for QuPath
export async function saveLabels(layer) {
  const nuclei = layer.nuclei, k = nuclei.names.length;
  const features = [...layer.labels].map(([i, label]) => {
    const logits = nuclei.logits.slice(i * k, (i + 1) * k);
    return {type: "Feature", geometry: {type: "Point", coordinates: [nuclei.x[i], nuclei.y[i]]}, properties: {
      objectType: "detection",
      classification: {name: label, color: labelColor(layer, label)},
      predictedClass: nuclei.names[logits.indexOf(Math.max(...logits))],
      measurements: Object.fromEntries(nuclei.names.map((name, c) => [`logit(${name})`, logits[c]])),
    }};
  });
  const base = (layer.fileName ?? `${layer.slide.name}_${layer.name}`).replace(/\.geojson$/i, "");
  if (await saveGeoJSON(`${base}_labels.geojson`, featureCollection(features))) layer.labelsSaved = true;
  layersChanged();
}

// the nucleus under a click, among the pane's shown layers with class logits, when zoomed in enough to see outlines
function nucleusAt(pane, x, y) {
  if (pane.screenScale() < MIN_DETECTION_SCALE) return null;
  let best = null;
  for (const layer of layersOf(pane.slide)) {
    const nuclei = layer.nuclei;
    if (!nuclei || ![...layer.classes.values()].some(cls => cls.detection && !cls.halo && cls.visible)) continue;
    for (let i = 0; i < nuclei.x.length; i++) {
      const squared = (nuclei.x[i] - x) ** 2 + (nuclei.y[i] - y) ** 2, radius = nuclei.radius[i] - HALO_GAP + 2;
      if (squared < radius ** 2 && (!best || squared < best.squared)) best = {layer, i, squared};
    }
  }
  return best;
}

// with no tool on, a click on a nucleus selects it for labelling, instead of zooming
export function wireReview(pane) {
  if (!MANUAL_REVIEW) return;
  pane.viewer.addHandler("canvas-click", event => {
    if (pane.tool || !event.quick) return;
    const point = pane.viewer.viewport.viewerElementToImageCoordinates(event.position), hit = nucleusAt(pane, point.x, point.y);
    if (!hit && !selection.current) return;
    event.preventDefaultAction = true;
    hit ? select(hit.layer, hit.i) : select(null);
  });
}
window.addEventListener("keydown", event => {
  const selected = selection.current;
  if (!selected || panes.some(pane => pane.tool) || event.metaKey || event.ctrlKey || event.altKey || ["INPUT", "SELECT", "TEXTAREA"].includes(event.target.tagName)) return;
  const names = selected.layer.nuclei.names, digit = Number(event.key);
  if (event.key === "0") labelNucleus(NOT_NUCLEUS);
  else if (Number.isInteger(digit) && digit >= 1 && digit <= names.length) labelNucleus(names[digit - 1]);
  else if (event.key === " ") skipNucleus();
  else if (event.key === "Escape") select(null);
  else return;
  event.preventDefault();
  event.stopPropagation();
}, true);
