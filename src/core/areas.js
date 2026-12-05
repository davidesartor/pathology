import {panesShowing} from "./state.js";
import {viewTurn, turnedBox} from "./geometry.js";
import {joinRings} from "./mask.js";
import {LINE_WIDTH, lineLength} from "./draw.js";

// a slide's areas, listed in the sidebar of each pane showing it: measurements {kind: "line", ring: [end, end]} and
// highlights {rings}, each with a number, a name, a colour and a line width, and highlights a fill

const SWATCH_GEAR = `<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="10" fill="var(--panel)"/><path fill-rule="evenodd" d="M8.56 3.76L8.65 1.51L11.35 1.51L11.44 3.76A6.4 6.4 0 0 1 13.39 4.57L15.05 3.04L16.96 4.95L15.43 6.61A6.4 6.4 0 0 1 16.24 8.56L18.49 8.65L18.49 11.35L16.24 11.44A6.4 6.4 0 0 1 15.43 13.39L16.96 15.05L15.05 16.96L13.39 15.43A6.4 6.4 0 0 1 11.44 16.24L11.35 18.49L8.65 18.49L8.56 16.24A6.4 6.4 0 0 1 6.61 15.43L4.95 16.96L3.04 15.05L4.57 13.39A6.4 6.4 0 0 1 3.76 11.44L1.51 11.35L1.51 8.65L3.76 8.56A6.4 6.4 0 0 1 4.57 6.61L3.04 4.95L4.95 3.04L6.61 4.57A6.4 6.4 0 0 1 8.56 3.76ZM12.6 10A2.6 2.6 0 1 0 7.4 10A2.6 2.6 0 1 0 12.6 10Z"/></svg>`;
// a colour swatch that opens an editor: the gear at its corner says so
export function swatchButton(title) {
  const button = Object.assign(document.createElement("button"), {className: "swatch-edit", title});
  button.innerHTML = SWATCH_GEAR;
  return button;
}

// the slide's areas changed: every pane showing it redraws, and its list is rebuilt except in `typing`, whose inputs keep focus
export function areasChanged(slide, typing = null) {
  for (const pane of panesShowing(slide)) {
    if (pane !== typing) renderAreas(pane);
    pane.draw();
  }
}

// undo steps back through the slide's areas and their shapes; names, colours and widths stay as last set
export function rememberAreas(slide) {
  (slide.history ??= []).push({areas: [...slide.areas], shapes: slide.areas.map(area => area.rings ?? area.ring)});
}
export function undoAreas(slide) {
  const before = slide?.history?.pop();
  if (!before) return;
  slide.areas.splice(0, Infinity, ...before.areas);
  for (const [i, area] of before.areas.entries()) area.rings ? area.rings = before.shapes[i] : area.ring = before.shapes[i];
  areasChanged(slide);
}
export function addArea(slide, area) {
  rememberAreas(slide);
  const number = (slide.areas.at(-1)?.number ?? 0) + 1;
  slide.areas.push({number, ...area(number)});
  areasChanged(slide);
}
function removeArea(slide, area) {
  rememberAreas(slide);
  slide.areas.splice(slide.areas.indexOf(area), 1);
  areasChanged(slide);
}
// a highlight joined into another, which keeps its name and colour
function mergeArea(slide, source, target) {
  rememberAreas(slide);
  target.rings = joinRings(target.rings, source.rings);
  slide.areas.splice(slide.areas.indexOf(source), 1);
  areasChanged(slide);
}

// fit the area on screen, as the view is turned
function goToArea({viewer}, area) {
  const points = (area.rings ?? [area.ring]).flat(), box = turnedBox(points, viewTurn(viewer));
  const {x: width, y: height} = viewer.viewport.getContainerSize();
  const scale = 0.85 * Math.min(width / Math.max(box.width, 1), height / Math.max(box.height, 1));  // screen px per slide px
  const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
  const centre = viewer.viewport.imageToViewportCoordinates((Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2);
  viewer.viewport.zoomTo(viewer.viewport.imageToViewportZoom(scale));
  viewer.viewport.panTo(centre);
}

export function renderAreas(pane) {
  const {slide} = pane;
  if (!slide?.areas.includes(pane.editingArea)) pane.editingArea = null;  // the area whose editor is open in this pane's list
  pane.part("areas").replaceChildren(...(slide?.areas ?? []).flatMap(area => {
    const row = document.createElement("div");
    row.className = "area";
    const thing = area.kind === "line" ? "measurement" : "highlight";
    row.innerHTML = `<input type="text" title="name of this ${thing}, shown by it" spellcheck="false"><button title="show this ${thing}">◎</button><button title="remove this ${thing}">×</button>`;
    const swatch = swatchButton(`colour and line width${area.kind === "line" ? "" : ", and merging into another highlight"}`);
    row.prepend(swatch);
    const [, name, showButton, remove] = row.children;
    [swatch.style.background, name.value] = [area.color, area.name];
    if (area.kind === "line") {
      name.placeholder = "Measure";
      name.after(Object.assign(document.createElement("span"), {className: "count", textContent: lineLength(slide, area.ring)}));
    }
    name.addEventListener("input", () => { area.name = name.value; areasChanged(slide, pane); });
    name.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === "Escape") name.blur(); });
    showButton.addEventListener("click", () => goToArea(pane, area));
    swatch.classList.toggle("active", pane.editingArea === area);
    swatch.addEventListener("click", () => { pane.editingArea = pane.editingArea === area ? null : area; renderAreas(pane); });
    remove.addEventListener("click", () => removeArea(slide, area));
    return pane.editingArea === area ? [row, areaEditor(pane, area, swatch)] : [row];
  }));
}

// an area's colour and line width, and for a highlight its fill and merging it into another
function areaEditor(pane, area, swatch) {
  const {slide} = pane;
  const editor = document.createElement("div");
  editor.className = "area-edit";
  editor.innerHTML = `<label>colour <input type="color"></label><label>width <input type="range" min="0.5" max="6" step="0.5"><span class="count"></span></label>`;
  const [color, width, shown] = editor.querySelectorAll("input, .count");
  color.value = area.color;
  color.addEventListener("input", () => { area.color = swatch.style.background = color.value; areasChanged(slide, pane); });
  const showWidth = () => { width.value = area.width ?? LINE_WIDTH; shown.textContent = `${width.value} px`; };
  width.addEventListener("input", () => { area.width = Number(width.value); showWidth(); areasChanged(slide, pane); });
  showWidth();
  if (!area.rings) return editor;
  editor.insertAdjacentHTML("beforeend", `<label title="shade the inside, as well as the outline">fill <input type="range" min="0" max="0.8" step="0.1"><span class="count"></span></label>`);
  const [fill, fillShown] = editor.lastChild.querySelectorAll("input, .count");
  const showFill = () => { fill.value = area.fill ?? 0; fillShown.textContent = `${Math.round(100 * fill.value)}%`; };
  fill.addEventListener("input", () => { area.fill = Number(fill.value); showFill(); areasChanged(slide, pane); });
  showFill();
  const others = slide.areas.filter(other => other !== area && other.rings);
  if (others.length) {
    const merge = document.createElement("select");
    merge.title = "join this highlight into another; the other keeps its name and colour";
    merge.append(new Option("Merge into…", ""), ...others.map(other => new Option(other.name || `Highlight ${other.number}`, other.number)));
    merge.addEventListener("change", () => mergeArea(slide, area, others.find(other => other.number === Number(merge.value))));
    editor.append(merge);
  }
  return editor;
}
