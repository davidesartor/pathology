import {slides, panes, hooks, linkedTo, redraw} from "../core/state.js";
import {drawAreas} from "../core/draw.js";
import {renderAreas} from "../core/areas.js";
import {measureTool} from "../core/tool-measure.js";
import {captureTool} from "../core/tool-capture.js";
import {start} from "../core/app.js";
import {MIN_DETECTION_SCALE, layersOf, layersChanged, unsavedLayer} from "./layers.js";
import {drawLayers, drawRegionNumbers, drawCaptureLayers} from "./draw-layers.js";
import {removeLayer, wireLayers, showLayerControls} from "./layers-ui.js";
import {wireFiles, takeDropped} from "./files.js";
import {roiTool, wireROIFiles} from "./roi.js";
import {dotsTool} from "./dots.js";
import {wireReview} from "./review.js";
import {wireDetection, showDetection, detectionBadge, detecting, moveDetection} from "./detect.js";

// the annotator: the core, with layers of nuclei, ROIs and dots over each slide, and nucleus detection
hooks.pane.push(pane => {
  pane.addTool("roi", roiTool(pane));
  pane.addTool("dots", dotsTool(pane));
  pane.addTool("measure", measureTool(pane));
  pane.addTool("capture", captureTool(pane));
  wireLayers(pane);
  wireFiles(pane);
  wireROIFiles(pane);
  wireReview(pane);
  wireDetection(pane);
});
hooks.controls.push(pane => { showLayerControls(pane); showDetection(pane); });
hooks.shown.push(pane => { showLayerControls(pane); showDetection(pane); renderAreas(pane); layersChanged(); });

// a linked pane with no layers of its own shows the other's, as panes linked to compare two scans of a slide share its px frame
const shownLayers = pane => {
  const own = layersOf(pane.slide);
  return own.length ? own : layersOf(linkedTo(pane)?.slide);
};
hooks.overlay.push((pane, {ctx, toDevice, dpr, scale, topLeft, bottomRight}) => {
  const layers = shownLayers(pane);
  ctx.setTransform(toDevice);
  drawLayers(pane, layers, scale, topLeft, bottomRight);
  drawRegionNumbers(ctx, layers, toDevice, dpr);
  drawAreas(ctx, pane.slide, pane.slide.areas, toDevice, dpr);
  pane.part("hint").hidden = !(scale < MIN_DETECTION_SCALE && layers.some(layer => [...layer.classes.values()].some(cls => cls.detection && !cls.dots && cls.visible)));
});
// captures show the layers that are on screen when they start, and the slide's measurements
hooks.capture.push(pane => {
  const layers = [...shownLayers(pane)], slide = pane.slide;
  return (context, toImagePx, size, downsample) => {
    drawCaptureLayers(context, layers, toImagePx, 1 / (downsample * size));
    drawRegionNumbers(context, layers, toImagePx, size);
    drawAreas(context, slide, slide.areas, toImagePx, size);
  };
});

// a slide's layers go with it; one opened again under the same name keeps them
hooks.closing.push(entry => {
  const busy = layersOf(entry).some(layer => layer.running || layer.queued), unsaved = layersOf(entry).some(unsavedLayer);
  return !(busy || unsaved) || confirm(`Close ${entry.name}? ${busy ? "Its nucleus detection stops and" : "Its"} unsaved ROIs, nuclei and dots are discarded.`);
});
hooks.closed.push(entry => {
  for (const layer of [...layersOf(entry)]) removeLayer(layer);
  layersChanged();
});
hooks.replaced.push((before, entry) => {
  entry.layers = layersOf(before);
  for (const layer of entry.layers) layer.slide = entry;
  moveDetection(before, entry);
});
hooks.badge.push(detectionBadge);
hooks.dropped.push(takeDropped);
window.addEventListener("beforeunload", event => {
  if (detecting() || slides.flatMap(layersOf).some(unsavedLayer)) event.preventDefault();
});

start();
// the first pane's layers by name, as its viewer and slide are, and a redraw
Object.defineProperties(window, {layers: {get: () => layersOf(panes[0].slide)}, draw: {value: redraw}});
