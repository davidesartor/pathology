import {unmirrored} from "./geometry.js";
import {app, panes} from "./state.js";

// how a pane's slide answers mice, fingers, pencils and trackpads while a tool is on.
// A tool that `draws` takes drags, so they neither pan nor zoom; one that only `clicks` leaves drags to pan

export function setFingersDraw(on) {
  app.fingersDraw = on;
  panes.forEach(pane => pane.applyGestures());
}
// touches a drawing tool leaves alone: with Fingers draw off a palm resting on the screen leaves no marks, nor does it while the pen is down
export const fingerOnly = (pane, event) => (!app.fingersDraw || pane.penDown) && event.pointerType === "touch";

export function attachGestures(pane) {
  const {viewer, part} = pane;

  pane.applyGestures = () => {
    const draws = !!pane.tool?.draws, clicks = draws || !!pane.tool?.clicks;
    for (const settings of [viewer.gestureSettingsMouse, viewer.gestureSettingsTouch, viewer.gestureSettingsPen]) {
      settings.dragToPan = !draws;
      settings.clickToZoom = !clicks;
    }
    // a double tap would zoom as it closes an outline or places a second dot, and a tap then a drag would zoom instead of tracing
    viewer.gestureSettingsTouch.dblClickToZoom = viewer.gestureSettingsTouch.dblClickDragToZoom = !clicks;
    if (!app.fingersDraw) viewer.gestureSettingsTouch.dragToPan = true;
    part("fingers-draw").checked = app.fingersDraw;
    part("fingers-draw-row").hidden = !draws || !navigator.maxTouchPoints;
    viewer.canvas.style.cursor = clicks ? "crosshair" : "";
  };
  part("fingers-draw").addEventListener("change", event => {
    app.fingersDrawChosen = true;
    setFingersDraw(event.target.checked);
  });

  // a press that draws stops the slide where it is: still gliding after a flick, it would carry the stroke along with it
  viewer.addHandler("canvas-press", event => {
    if (!pane.tool?.draws || fingerOnly(pane, event)) return;
    viewer.viewport.panTo(viewer.viewport.getCenter(true), true);
    viewer.viewport.zoomTo(viewer.viewport.getZoom(true), null, true);
  });

  // a second finger turns a press into a pinch, which pans and zooms: what the press began is dropped
  const fingers = new Set();
  pane.penDown = false;
  viewer.container.addEventListener("pointerdown", event => {
    if (event.pointerType === "pen") pane.penDown = true;
    if (event.pointerType !== "touch") return;
    fingers.add(event.pointerId);
    if (fingers.size === 2 && app.fingersDraw) {
      pane.tool?.dropPress?.();
      pane.draw();
    }
  }, true);
  for (const type of ["pointerup", "pointercancel"]) {
    window.addEventListener(type, event => {
      // a pen press counts once it ends on its own, not cancelled by iPadOS, so a pen that never drew leaves fingers drawing
      if (event.pointerType === "pen" && pane.penDown && type === "pointerup" && !app.fingersDrawChosen) setFingersDraw(false);
      if (event.pointerType === "pen") pane.penDown = false;
      fingers.delete(event.pointerId);
    }, true);
  }

  // iPadOS takes a pencil's touches for Scribble, text selection or a double-tap zoom unless they are cancelled, which leaves its pointermoves
  // cancelled or missing and OSD with only a stroke's ends: while the pencil touches the slide, its drags come from its touches instead
  let stylusAt = null;  // the pencil's last place on the slide, in canvas px
  const stylusTouch = touches => [...touches].find(touch => touch.touchType === "stylus");
  const canvasPoint = touch => {
    const rect = viewer.canvas.getBoundingClientRect();
    return new OpenSeadragon.Point(touch.clientX - rect.left, touch.clientY - rect.top);
  };
  viewer.container.addEventListener("touchstart", event => {
    const touch = stylusTouch(event.changedTouches);
    if (!touch) return;
    event.preventDefault();
    if (viewer.canvas.contains(touch.target)) stylusAt = canvasPoint(touch);
  }, {passive: false});
  viewer.container.addEventListener("touchmove", event => {
    const touch = stylusTouch(event.touches);
    if (!touch) return;
    event.preventDefault();
    if (!stylusAt || !pane.penDown) return;
    const position = canvasPoint(touch), delta = position.minus(stylusAt);
    stylusAt = position;
    const drag = {tracker: viewer.innerTracker, pointerType: "pen", position, delta, shift: event.shiftKey, originalEvent: event, preventDefaultAction: false};
    viewer.raiseEvent("canvas-drag", drag);
    if (!drag.preventDefaultAction && viewer.gestureSettingsPen.dragToPan) {
      if (viewer.viewport.getFlip()) delta.x = -delta.x;
      viewer.viewport.panBy(viewer.viewport.deltaPointsFromPixels(delta.negate()));
    }
  }, {passive: false});
  for (const type of ["touchend", "touchcancel"]) viewer.container.addEventListener(type, event => { if (stylusTouch(event.changedTouches)) stylusAt = null; });
  viewer.innerTracker.preProcessEventHandler = info => { if (stylusAt && info.eventType === "pointermove" && info.pointerType === "pen") info.preventGesture = true; };
  // while the pen is down, a palm moves nothing either
  for (const type of ["canvas-drag", "canvas-drag-end"]) viewer.addHandler(type, event => { if (pane.penDown && event.pointerType === "touch") event.preventDefaultAction = true; });
  viewer.addHandler("canvas-pinch", event => { if (pane.penDown) event.preventDefaultPanAction = event.preventDefaultZoomAction = true; });

  // while a tool draws, a trackpad works as in map apps, since dragging draws: two fingers pan and a pinch zooms
  // (Chrome sends a pinch as ctrl+wheel, Safari as gesture events)
  const pointerPoint = event => {
    const rect = viewer.container.getBoundingClientRect();
    return viewer.viewport.pointFromPixel(unmirrored(viewer, new OpenSeadragon.Point(event.clientX - rect.left, event.clientY - rect.top)));
  };
  viewer.container.addEventListener("wheel", event => {
    if (!pane.tool?.draws) return;
    event.preventDefault();
    event.stopPropagation();
    const unit = event.deltaMode === 1 ? 16 : 1;  // lines or px
    if (event.ctrlKey) viewer.viewport.zoomBy(Math.exp(-event.deltaY * unit / 100), pointerPoint(event), true);
    else viewer.viewport.panBy(viewer.viewport.deltaPointsFromPixels(new OpenSeadragon.Point((viewer.viewport.getFlip() ? -1 : 1) * event.deltaX * unit, event.deltaY * unit)), true);
    viewer.viewport.applyConstraints();
  }, {capture: true, passive: false});
  let gestureScale = 1, touches = 0;  // iOS also sends a touch pinch as gesture events, which OSD has already zoomed by
  for (const type of ["touchstart", "touchend", "touchcancel"]) viewer.container.addEventListener(type, event => touches = event.touches.length, {passive: true});
  viewer.container.addEventListener("gesturestart", event => { if (pane.tool?.draws) { event.preventDefault(); gestureScale = 1; } });
  viewer.container.addEventListener("gesturechange", event => {
    if (!pane.tool?.draws) return;
    event.preventDefault();
    if (touches) return;
    viewer.viewport.zoomBy(event.scale / gestureScale, pointerPoint(event), true);
    viewer.viewport.applyConstraints();
    gestureScale = event.scale;
  });
}
