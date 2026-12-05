import {$} from "../core/dom.js";
import {app} from "../core/state.js";
import {inRing, ringDepths} from "../core/geometry.js";
import {strokeRings} from "../core/mask.js";
import {shapeTool} from "../core/tool-shape.js";
import {layersOf, newLayer, layerClass, addPolygon, layersChanged} from "./layers.js";
import {readFeatures, regionRings, saveGeoJSON, featureCollection} from "./geojson.js";

// ROIs: regions drawn on a slide, outlined or painted. Each slide's form one layer, `drawn` being its closed rings in slide px;
// a shape wholly inside another is an exclusion zone, and one inside that is a region again. Saved as QuPath annotations
const DRAWN_COLOR = [0, 255, 255];
const EXCLUSION_COLOR = [255, 60, 60];

export function drawnLayer(slide) {
  const layer = layersOf(slide).find(layer => layer.drawn) ?? newLayer("ROIs", slide);
  layer.drawn ??= [];
  return layer;
}

function rebuildDrawn(layer) {
  const before = new Map(layer.classes);
  layer.classes.clear();
  const depths = ringDepths(layer.drawn);
  for (const [i, ring] of layer.drawn.entries()) {
    const cls = depths[i] % 2 ? layerClass(layer, "Exclusion", EXCLUSION_COLOR, false) : layerClass(layer, "ROI", DRAWN_COLOR, false);
    const {visible = true, color = cls.color, width = cls.width, fill = cls.fill} = before.get(cls.name) ?? {};
    Object.assign(cls, {visible, color, width, fill});
    cls.count++;
    addPolygon(cls, [ring]);
  }
  layersChanged();
}

// every change replaces the layer's rings, and the rings before it are kept for undo
function changeDrawn(layer, drawn, saved = false) {
  (layer.history ??= []).push(layer.drawn);
  layer.drawn = drawn;
  layer.saved = saved;
  rebuildDrawn(layer);
}
function undoROIs(slide) {
  const layer = layersOf(slide).find(layer => layer.history?.length);
  if (!layer) return;
  layer.drawn = layer.history.pop();
  layer.saved = false;
  rebuildDrawn(layer);
}

// a brush stroke {points, radius, erase} in slide px, laid on the slide's ROIs: painting joins those it touches, and a gap left
// inside one, or erased from it, is an exclusion zone. A stroke that changes nothing, as erasing within a zone, leaves no undo step
export function strokeROIs(slide, stroke) {
  if (stroke.erase && !layersOf(slide).some(layer => layer.drawn)) return;
  const layer = drawnLayer(slide), drawn = strokeRings(layer.drawn, stroke);
  if (drawn !== layer.drawn) changeDrawn(layer, drawn);
}

// regions from a file join the slide's ROIs, so they can be drawn on, undone and saved alike; they count as saved unless ROIs drawn before are not
export function addROIs(slide, rings) {
  const layer = drawnLayer(slide), unsaved = layer.drawn.length && !layer.saved;
  changeDrawn(layer, [...layer.drawn, ...rings], !unsaved);
}

export function roiTool(pane) {
  return shapeTool(pane, {
    name: "roi", button: "draw-roi", color: `rgb(${DRAWN_COLOR})`, eraseColor: `rgb(${EXCLUSION_COLOR})`, width: 3,
    addOutline(corners) {
      const layer = drawnLayer(pane.slide);
      changeDrawn(layer, [...layer.drawn, [...corners, corners[0]]]);
    },
    applyStroke: stroke => strokeROIs(pane.slide, stroke),
    undo: () => undoROIs(pane.slide),
  });
}

// one polygon per region, with the exclusion zones directly inside it as holes
async function saveROIs(slide) {
  const layer = layersOf(slide).find(layer => layer.drawn?.length);
  if (!layer) return;
  const depths = ringDepths(layer.drawn);
  const features = layer.drawn.filter((ring, i) => depths[i] % 2 === 0).map(ring => {
    const depth = depths[layer.drawn.indexOf(ring)];
    const holes = layer.drawn.filter((hole, i) => depths[i] === depth + 1 && hole.every(point => inRing(point, ring)));
    return {
      type: "Feature",
      geometry: {type: "Polygon", coordinates: [ring, ...holes]},
      properties: {objectType: "annotation", classification: {name: "ROI", color: DRAWN_COLOR}},
    };
  });
  if (await saveGeoJSON(`${slide.name}_roi.geojson`, featureCollection(features))) layer.saved = true;
  layersChanged();
}

export function wireROIFiles(pane) {
  pane.part("save-roi").addEventListener("click", () => saveROIs(pane.slide));
  pane.part("load-roi").addEventListener("click", () => { app.activePane = pane; $("roi-file").click(); });
}
// the picked file's regions go to the pane whose Load ROI was pressed
$("roi-file").addEventListener("change", async () => {
  const [file] = $("roi-file").files, pane = app.activePane, slide = pane.slide;
  $("roi-file").value = "";
  if (!file || !slide) return;
  let rings;
  try {
    rings = regionRings(await readFeatures(file));
  } catch (error) {
    return pane.setLoading(`could not load ${file.name}: ${error.message}`);
  }
  if (!rings.length) return pane.setLoading(`${file.name} has no regions (polygons that are not nuclei)`);
  addROIs(slide, rings);
});
