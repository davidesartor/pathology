import {remembered, remember, showChoice, onChoice, isUndoKey} from "./dom.js";
import {settingsChanged} from "./state.js";
import {strokeOutline} from "./draw.js";

// drawing shapes on a slide: outlined corner by corner or traced in a drag, or painted and erased with a brush.
// What the shapes become is the target's business: highlights in the viewer, ROIs in the annotator

const CLOSE_DISTANCE = 10;  // screen px from the first corner within which a click closes the outline
const TRACE_STEP = 4;  // screen px between traced points

// the brush: outline, paint or erase, and its width in screen px; kept for the next visit
export const brush = {mode: matchMedia("(pointer: coarse)").matches ? "paint" : "outline", size: 40, ...remembered("highlight-brush")};
export function changeBrush(change) {
  Object.assign(brush, change);
  remember("highlight-brush", brush);
  settingsChanged();
}

// target: {name, button, color, eraseColor, width (the outline's, screen px), dragCloses (a single traced stroke is a whole outline),
// addOutline(corners), applyStroke({points, radius, erase}), undo()}, all in slide px. Its controls are the parts
// `${name}-mode` and `${name}-undo`, with brush, brush-size, outline-help and paint-help
export function shapeTool(pane, target) {
  const {part} = pane;
  let draft = [];  // corners of the outline being drawn, in slide px
  let draftStrokes = [];  // where in draft each click or drag began, for undo
  let pressed = null;  // {position, dragged} while the pointer is down on an outline
  let pointer = null;  // pointer in slide px, for the line to the next corner and the brush's circle
  let stroke = null;  // {points, radius, erase} in slide px, while painting
  const painting = () => brush.mode !== "outline";

  function finishDraft() {
    const corners = draft.filter((point, i) => i === 0 || pane.screenDistance(point, draft[i - 1]) >= 2);  // a double-click's second corner
    [draft, draftStrokes] = [[], []];
    if (corners.length >= 3) target.addOutline(corners.map(([x, y]) => [Math.round(x), Math.round(y)]));
    pane.draw();
  }
  function undo() {
    if (!draft.length) return target.undo();
    draft.length = draftStrokes.pop();
    pane.draw();
  }
  function showBrush() {
    showChoice(part(`${target.name}-mode`), brush.mode);
    part("brush").hidden = part("paint-help").hidden = !painting();
    part("outline-help").hidden = painting();
    part("brush-size").value = brush.size;
  }
  onChoice(part(`${target.name}-mode`), mode => changeBrush({mode}));
  part("brush-size").addEventListener("input", () => changeBrush({size: Number(part("brush-size").value)}));
  part(`${target.name}-undo`).addEventListener("click", undo);
  showBrush();

  return {
    draws: true, button: target.button,
    leave() { if (draft.length) finishDraft(); stroke = pressed = null; },
    reset() { [draft, draftStrokes, stroke, pressed] = [[], [], null, null]; },
    settingsChanged() {
      if (painting() && draft.length) finishDraft();
      showBrush();
    },
    // with the brush, a press starts a stroke, laid on the shapes when released; else a click places a corner and a drag traces
    press(event) {
      if (!painting()) return void (pressed = {position: event.position, dragged: false});
      pointer = pane.slidePoint(event.position);
      stroke = {points: [pointer], radius: brush.size / 2 / pane.screenScale(), erase: brush.mode === "erase"};
      pane.draw();
    },
    drag(event) {
      if (stroke) {
        pointer = pane.slidePoint(event.position);
        if (pane.screenDistance(pointer, stroke.points.at(-1)) >= 2) stroke.points.push(pointer);
        return pane.draw();
      }
      if (!pressed) return;
      if (!pressed.dragged) {
        if (event.position.distanceTo(pressed.position) < TRACE_STEP) return;
        pressed.dragged = true;
        draftStrokes.push(draft.length);
        draft.push(pane.slidePoint(pressed.position));
      }
      pointer = pane.slidePoint(event.position);
      if (pane.screenDistance(pointer, draft.at(-1)) >= TRACE_STEP) draft.push(pointer);
      pane.draw();
    },
    release(event) {
      if (stroke) {
        const laid = stroke;
        stroke = null;
        target.applyStroke(laid);
        return pane.draw();
      }
      if (!pressed) return;
      const {dragged} = pressed;
      pressed = null;
      if (dragged) return void (target.dragCloses && draftStrokes.length === 1 && finishDraft());
      const point = pane.slidePoint(event.position);
      if (draft.length >= 3 && pane.screenDistance(point, draft[0]) < CLOSE_DISTANCE) return finishDraft();
      draftStrokes.push(draft.length);
      draft.push(point);
      pane.draw();
    },
    doubleClick() { if (!painting()) finishDraft(); },
    // a second finger: the stroke or the corners this press traced are dropped
    dropPress() {
      if (stroke) stroke = null;
      else if (pressed?.dragged) draft.length = draftStrokes.pop();
      pressed = null;
    },
    move(event, point) {
      pointer = point;
      if (draft.length || painting()) pane.draw();
    },
    pointerLeft() { if (painting() && !stroke) { pointer = null; pane.draw(); } },
    key(event) {
      if (event.key === "Enter") finishDraft();
      else if (event.key === "Escape") draft.length ? ([draft, draftStrokes] = [[], []], pane.draw()) : pane.setTool(null);
      else if (isUndoKey(event)) undo();
      else return false;
      return true;
    },
    draw({ctx, scale}) {
      // the outline being drawn, with a line to the pointer and its first corner filled when a click would close it
      if (draft.length) {
        const path = new Path2D();
        path.moveTo(...draft[0]);
        for (const point of draft) path.lineTo(...point);
        if (pointer && !pressed?.dragged) path.lineTo(...pointer);
        ctx.lineJoin = ctx.lineCap = "round";
        strokeOutline(ctx, path, scale, target.color, target.width);
        const closes = draft.length >= 3 && pointer && pane.screenDistance(pointer, draft[0]) < CLOSE_DISTANCE;
        ctx.beginPath();
        ctx.arc(...draft[0], (closes ? 7 : 5) / scale, 0, 2 * Math.PI);
        ctx.fillStyle = closes ? target.color : "black";
        ctx.fill();
        ctx.stroke();
      }
      // the stroke being painted, and the brush about the pointer
      if (stroke) {
        ctx.beginPath();
        for (const point of stroke.points) ctx.lineTo(...point);
        if (stroke.points.length === 1) ctx.lineTo(...stroke.points[0]);
        Object.assign(ctx, {lineWidth: 2 * stroke.radius, lineCap: "round", lineJoin: "round", strokeStyle: stroke.erase ? target.eraseColor : target.color, globalAlpha: 0.4});
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      if (painting() && pointer) {
        ctx.beginPath();
        ctx.arc(...pointer, brush.size / 2 / scale, 0, 2 * Math.PI);
        Object.assign(ctx, {lineWidth: 1.5 / scale, strokeStyle: brush.mode === "erase" ? target.eraseColor : target.color});
        ctx.stroke();
      }
    },
  };
}
