import {remember, showChoice, onChoice} from "./dom.js";
import {hooks, settingsChanged} from "./state.js";
import {toScreen, viewTurn, turnedBox} from "./geometry.js";
import {drawCaption} from "./draw.js";
import {captureSettings, imageDownsample, renderCapture, whiteBehind, saveFile} from "./capture.js";

// Capture: a frame over the slide, moved and resized by hand or typed in µm, saved as an image with what is drawn on the slide

function changeCaptureSettings(change) {
  Object.assign(captureSettings, change);
  remember("capture-settings", captureSettings);
  settingsChanged();
}
const captureAspect = () => {
  if (captureSettings.shape === "free") return null;
  const [width, height] = captureSettings.shape.split(":").map(Number);
  return captureSettings.portrait ? height / width : width / height;
};

export function captureTool(pane) {
  const {viewer, part} = pane;
  let frame = null;  // its centre in slide px, and its sides in slide px along the screen's axes
  let frameDrag = null;  // what the press grabbed: {move, centre, start} to move it, {corner, fixed} (opposite corner) to resize it

  // the frame on screen, in screen px
  const frameRect = () => {
    const centre = toScreen(viewer, ...frame.centre), scale = pane.screenScale();
    return {left: centre.x - frame.width * scale / 2, top: centre.y - frame.height * scale / 2, width: frame.width * scale, height: frame.height * scale};
  };
  const setFrameRect = ({left, top, width, height}) => {
    const scale = pane.screenScale();
    frame = {centre: pane.slidePoint(new OpenSeadragon.Point(left + width / 2, top + height / 2)), width: width / scale, height: height / scale};
  };
  // fit `width` × `height` screen px to the frame's shape, no larger than 90% of the view, about the frame's centre
  function shapeFrame(width, height) {
    const aspect = captureAspect(), view = viewer.viewport.getContainerSize();
    if (aspect) [width, height] = width / height > aspect ? [height * aspect, height] : [width, width / aspect];
    const shrink = Math.min(1, 0.9 * view.x / width, 0.9 * view.y / height);
    const centre = frame ? toScreen(viewer, ...frame.centre) : {x: view.x / 2, y: view.y / 2};
    setFrameRect({left: centre.x - width * shrink / 2, top: centre.y - height * shrink / 2, width: width * shrink, height: height * shrink});
  }
  // the frame opens on the view's centre, as large as the last one saved if that fits, else at 60% of the view
  function placeFrame() {
    if (!pane.slide || !viewer.world.getItemCount()) return void (frame = null);
    const view = viewer.viewport.getContainerSize(), scale = pane.screenScale(), {size} = captureSettings;
    frame = null;
    if (size && size.width * scale <= 0.9 * view.x && size.height * scale <= 0.9 * view.y) shapeFrame(size.width * scale, size.height * scale);
    else shapeFrame(0.6 * view.x, 0.6 * view.y);
  }
  // a typed side in µm; a fixed shape carries the other side along, and the view zooms out if the frame would not fit
  function setFrameMicrons(side, microns) {
    if (frame && microns > 0 && pane.slide.mpp) {
      const length = microns / pane.slide.mpp, aspect = captureAspect();
      if (side === "width") frame = {...frame, width: length, height: aspect ? length / aspect : frame.height};
      else frame = {...frame, height: length, width: aspect ? length * aspect : frame.width};
      const view = viewer.viewport.getContainerSize(), scale = pane.screenScale();
      const fit = Math.min(0.9 * view.x / (frame.width * scale), 0.9 * view.y / (frame.height * scale));
      if (fit < 1) {
        viewer.viewport.zoomTo(viewer.viewport.imageToViewportZoom(scale * fit), null, true);
        viewer.viewport.panTo(viewer.viewport.imageToViewportCoordinates(...frame.centre), true);
      }
    }
    pane.draw();
  }
  // corners of the frame in slide px, clockwise from the top left on screen
  function frameRing() {
    const turn = viewTurn(viewer), back = turn.inverse(), centre = turn.transformPoint({x: frame.centre[0], y: frame.centre[1]});
    return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => {
      const {x, y} = back.transformPoint({x: centre.x + sx * frame.width / 2, y: centre.y + sy * frame.height / 2});
      return [x, y];
    });
  }
  // what a press at `position` grabs: a corner, the frame itself, or nothing (the slide pans)
  function frameHit(position) {
    const {left, top, width, height} = frameRect();
    const corners = [[left, top], [left + width, top], [left + width, top + height], [left, top + height]];
    const corner = corners.findIndex(([x, y]) => Math.hypot(position.x - x, position.y - y) < 12);
    if (corner >= 0) return {corner, fixed: pane.slidePoint(new OpenSeadragon.Point(...corners[(corner + 2) % 4]))};
    if (position.x > left && position.x < left + width && position.y > top && position.y < top + height) return {move: true};
    return null;
  }

  // the capture settings: picked as toggles, and kept for the next capture
  function showSettings() {
    showChoice(part("capture-shape"), captureSettings.shape);
    part("capture-turn").classList.toggle("active", captureSettings.portrait);
    showChoice(part("capture-corner"), captureSettings.corner);
    showChoice(part("capture-format"), captureSettings.format);
    showChoice(part("capture-resolution"), captureSettings.resolution);
  }
  // the frame takes the shape chosen; turned, its sides swap
  function reshape(change, swap = false) {
    changeCaptureSettings(change);
    if (!frame) return;
    const {width, height} = frameRect();
    swap ? shapeFrame(height, width) : shapeFrame(width, height);
    pane.draw();
  }
  onChoice(part("capture-shape"), shape => reshape({shape}));
  part("capture-turn").addEventListener("click", () => reshape({portrait: !captureSettings.portrait}, true));
  // a side typed in µm is set on Enter or on leaving its box
  for (const side of ["width", "height"]) {
    const input = part(`capture-${side}`);
    input.addEventListener("change", () => setFrameMicrons(side, parseFloat(input.value.replace(",", "."))));
    input.addEventListener("keydown", event => { if (event.key === "Enter") input.blur(); });
  }
  onChoice(part("capture-corner"), corner => changeCaptureSettings({corner}));
  onChoice(part("capture-format"), format => changeCaptureSettings({format}));
  onChoice(part("capture-resolution"), resolution => changeCaptureSettings({resolution: Number(resolution)}));
  showSettings();

  async function save() {
    if (!frame) return;
    changeCaptureSettings({size: {width: frame.width, height: frame.height}});
    const ring = frameRing(), turn = viewTurn(viewer), downsample = imageDownsample(turnedBox(ring, turn));
    const [x, y] = [Math.round(Math.max(0, Math.min(...ring.map(([x]) => x)))), Math.round(Math.max(0, Math.min(...ring.map(([, y]) => y))))];
    const {format} = captureSettings, name = `${pane.slide.name}_x${x}_y${y}${downsample > 1 ? `_1to${downsample}` : ""}.${format === "jpeg" ? "jpg" : "png"}`;
    // the slide, its overlays and the view as they are now: they may change while the picker is open
    const slide = pane.slide, scale = pane.screenScale(), caption = {corner: captureSettings.corner}, overlays = hooks.capture.map(snapshot => snapshot(pane));
    try {
      await saveFile(name, format, async () => {
        const canvas = await renderCapture(slide, ring, turn, scale, caption, overlays, fraction => pane.setLoading(`reading the capture: ${Math.round(fraction * 100)}%`));
        pane.setLoading("saving the capture…");
        if (format === "jpeg") whiteBehind(canvas);
        return canvas.convertToBlob({type: `image/${format}`, quality: 0.92});
      });
      pane.setLoading("");
    } catch (error) {
      pane.setLoading(`could not save the capture: ${error.message}`);
    }
  }
  part("capture-save").addEventListener("click", save);

  return {
    needsSide: true, coversNavigator: true,  // the navigator would cover the frame's corner
    enter: placeFrame, opened: placeFrame, resized: placeFrame, settingsChanged: showSettings,
    leave() { frameDrag = null; },
    press(event) {
      if (!frame) return;
      const hit = frameHit(event.position);
      frameDrag = hit && {...hit, start: event.position, centre: toScreen(viewer, ...frame.centre)};
    },
    drag(event) {
      if (!frameDrag) return;
      event.preventDefaultAction = true;
      if (frameDrag.move) {
        const {centre, start} = frameDrag;
        frame.centre = pane.slidePoint(new OpenSeadragon.Point(centre.x + event.position.x - start.x, centre.y + event.position.y - start.y));
      } else {
        // the opposite corner stays put; a fixed shape grows to cover the pointer
        const fixed = toScreen(viewer, ...frameDrag.fixed), aspect = captureAspect();
        let [width, height] = [Math.max(8, Math.abs(event.position.x - fixed.x)), Math.max(8, Math.abs(event.position.y - fixed.y))];
        if (aspect) [width, height] = width / height > aspect ? [width, width / aspect] : [height * aspect, height];
        const [left, top] = [event.position.x < fixed.x ? fixed.x - width : fixed.x, event.position.y < fixed.y ? fixed.y - height : fixed.y];
        setFrameRect({left, top, width, height});
      }
      pane.draw();
    },
    dragEnd(event) { if (frameDrag) event.preventDefaultAction = true; },
    click(event) { event.preventDefaultAction = true; },
    move(event) {
      if (!frame || event.originalEvent?.buttons) return;
      const hit = frameHit(event.position);
      viewer.canvas.style.cursor = !hit ? "" : hit.move ? "move" : hit.corner % 2 ? "nesw-resize" : "nwse-resize";
    },
    key(event) {
      if (event.key === "Escape") pane.setTool(null);
      else if (event.key === "Enter") save();
      else return false;
      return true;
    },
    // the slide outside the frame darkened, handles on its corners, its caption as it will be saved, and the image's size in the panel
    draw({ctx, dpr, width, height}) {
      if (!frame) return;
      const {slide} = pane, rect = frameRect(), box = turnedBox(frameRing(), viewTurn(viewer)), downsample = imageDownsample(box);
      const [outWidth, outHeight] = [Math.max(1, Math.ceil(box.width / downsample)), Math.max(1, Math.ceil(box.height / downsample))];
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const shade = new Path2D();
      shade.rect(0, 0, width, height);
      shade.rect(rect.left, rect.top, rect.width, rect.height);
      ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
      ctx.fill(shade, "evenodd");
      ctx.save();
      ctx.beginPath();
      ctx.rect(rect.left, rect.top, rect.width, rect.height);
      ctx.clip();
      const outputScale = rect.width / outWidth;  // screen px per image px
      drawCaption(ctx, slide, outWidth, outHeight, downsample, captureSettings, new DOMMatrix([dpr, 0, 0, dpr, 0, 0]).translate(rect.left, rect.top).scale(outputScale));
      ctx.restore();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "#fff";
      ctx.strokeRect(rect.left, rect.top, rect.width, rect.height);
      ctx.fillStyle = "#fff";
      ctx.strokeStyle = "rgba(0, 0, 0, 0.7)";
      for (const [x, y] of [[rect.left, rect.top], [rect.left + rect.width, rect.top], [rect.left + rect.width, rect.top + rect.height], [rect.left, rect.top + rect.height]]) {
        ctx.fillRect(x - 5, y - 5, 10, 10);
        ctx.strokeRect(x - 5, y - 5, 10, 10);
      }
      for (const [side, length] of [["width", box.width], ["height", box.height]]) {
        const input = part(`capture-${side}`);
        input.disabled = !slide.mpp;
        if (document.activeElement !== input) input.value = slide.mpp ? +(length * slide.mpp).toPrecision(4) : "";
      }
      part("capture-size").textContent = `${outWidth.toLocaleString()} × ${outHeight.toLocaleString()} px` + (downsample > captureSettings.resolution ? ` — too large for this browser at that resolution, so saved at 1/${downsample}` : "");
      part("capture-size").classList.toggle("warn", downsample > captureSettings.resolution);
    },
  };
}
