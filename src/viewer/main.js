import {hooks} from "../core/state.js";
import {drawAreas} from "../core/draw.js";
import {renderAreas} from "../core/areas.js";
import {measureTool} from "../core/tool-measure.js";
import {captureTool} from "../core/tool-capture.js";
import {start} from "../core/app.js";
import {highlightTool} from "./highlight.js";

// the viewer: the core, with highlights
hooks.pane.push(pane => {
  pane.addTool("highlight", highlightTool(pane));
  pane.addTool("measure", measureTool(pane));
  pane.addTool("capture", captureTool(pane));
});
hooks.shown.push(renderAreas);
hooks.overlay.push((pane, {ctx, toDevice, dpr}) => drawAreas(ctx, pane.slide, pane.slide.areas, toDevice, dpr));
// captures show the slide's highlights and measurements, as they are when the capture is read
hooks.capture.push(({slide}) => (context, toImagePx, size) => drawAreas(context, slide, slide.areas, toImagePx, size));
start();
