import {isUndoKey} from "./dom.js";
import {toScreen} from "./geometry.js";
import {LINE_COLOR, LINE_WIDTH, drawAreas} from "./draw.js";
import {addArea, undoAreas} from "./areas.js";

// measuring: a drag, or two clicks, draws a line kept with the slide's areas; shift snaps it level or upright on screen
const SECOND_CLICK = 10;  // screen px a press must be from the first end to be the line's second
const DRAG_STEP = 4;  // screen px a press must move to be a drag

export function measureTool(pane) {
  const {viewer} = pane;
  let start = null;  // slide px of the line's first end, while it is drawn
  let pressed = null;  // {position, dragged, started (this press placed the first end)} while the pointer is down
  let pointer = null;  // where the line would end, in slide px

  const lineEnd = (position, shift) => {
    if (!shift) return pane.slidePoint(position);
    const from = toScreen(viewer, ...start);
    const level = Math.abs(position.x - from.x) >= Math.abs(position.y - from.y);
    return pane.slidePoint(new OpenSeadragon.Point(level ? position.x : from.x, level ? from.y : position.y));
  };
  function finishLine(end) {
    const ring = [start, end].map(([x, y]) => [Math.round(x), Math.round(y)]);
    const long = pane.screenDistance(start, end) >= 4;
    start = null;
    if (long) addArea(pane.slide, () => ({kind: "line", name: "", color: LINE_COLOR, width: LINE_WIDTH, ring}));
    pane.draw();
  }
  // a line begun is dropped; else the slide's last change is undone
  const undo = () => start ? (start = null, pane.draw()) : undoAreas(pane.slide);
  pane.part("measure-undo").addEventListener("click", undo);

  return {
    draws: true,
    leave() { start = pressed = null; },
    reset() { start = pressed = null; },
    press(event) {
      pressed = {position: event.position, dragged: false, started: !start};
      start ??= pane.slidePoint(event.position);
    },
    drag(event) {
      if (!pressed) return;
      if (event.position.distanceTo(pressed.position) >= DRAG_STEP) pressed.dragged = true;
      pointer = lineEnd(event.position, event.originalEvent?.shiftKey);
      pane.draw();
    },
    release(event) {
      if (!pressed) return;
      const {dragged, position} = pressed;
      pressed = null;
      // a click that only placed the first end waits for the second
      if (dragged || pane.screenDistance(start, pane.slidePoint(position)) >= SECOND_CLICK || event.position.distanceTo(position) >= DRAG_STEP) finishLine(lineEnd(event.position, event.originalEvent?.shiftKey));
    },
    dropPress() {
      if (pressed?.started) start = null;
      pressed = null;
    },
    move(event) {
      if (!start || pressed) return;
      pointer = lineEnd(event.position, event.originalEvent?.shiftKey);
      pane.draw();
    },
    key(event) {
      if (event.key === "Escape") start ? (start = null, pane.draw()) : pane.setTool(null);
      else if (isUndoKey(event)) undo();
      else return false;
      return true;
    },
    draw({ctx, toDevice, dpr}) {
      if (start && pointer) drawAreas(ctx, pane.slide, [{kind: "line", color: LINE_COLOR, ring: [start, pointer]}], toDevice, dpr);
    },
  };
}
