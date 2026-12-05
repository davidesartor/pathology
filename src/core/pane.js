import {$} from "./dom.js";
import {slides, panes, app, hooks, linkedTo} from "./state.js";
import {openEntry} from "./slides.js";
import {toImage, toScreen, straight, onScreen} from "./geometry.js";
import {micronsText} from "./draw.js";
import {eyepiece, FIELD_FILL, screenMmPerPx, changeEyepiece} from "./scope.js";
import {side, phone, setSideCollapsed} from "./chrome.js";
import {follow, pickSlide, closeSlide, setSplit, setLinked, openFolder} from "./workspace.js";
import {attachGestures, fingerOnly} from "./gestures.js";
import {attachInfo} from "./info.js";

// A pane shows one slide in its own OpenSeadragon viewer, with its own view, tool and controls: its bars float over the slide,
// and its section of the sidebar holds its tool's options and what is drawn on its slide. Each is a copy of #pane-template,
// whose elements are found by their data-part; the first pane's also get that as their id.
//
// A tool is an object in pane.tools, picked with the toolbar button of its name and at most one at a time. All of these are optional:
//   draws, clicks     whether drags, or only clicks, are the tool's (see gestures.js)
//   needsSide         its options must be seen, so the sidebar opens for it even on a phone
//   coversNavigator   the navigator is hidden while it is on
//   enter(), leave()  it was picked, or another was
//   press, drag, dragEnd, release, click, doubleClick (OSD's canvas events), move(event, [x, y]), pointerLeft()
//   dropPress()       a second finger turned the press into a pinch
//   reset()           the pane's slide changed: what was being drawn is gone
//   key(event)        true if the key was the tool's
//   draw(view)        its marks, over the pane's overlays
//   resized(), opened(), settingsChanged()
export function createPane(index) {
  const root = $("pane-template").content.firstElementChild.cloneNode(true);
  const sideSection = root.querySelector('[data-part="pane-side"]');
  const part = name => root.querySelector(`[data-part="${name}"]`) ?? sideSection.querySelector(`[data-part="${name}"]`);
  if (index === 0) for (const element of root.querySelectorAll("[data-part]")) element.id = element.dataset.part;
  $("panes").append(root);
  $("pane-sides").append(sideSection);
  part("pane-name").textContent = index === 0 ? "Left" : "Right";
  const viewer = OpenSeadragon({
    prefixUrl: "https://cdn.jsdelivr.net/npm/openseadragon@5.0.1/build/openseadragon/images/", drawer: "canvas", maxZoomPixelRatio: 4, element: part("viewer"),
    showNavigator: true, navigatorPosition: "TOP_RIGHT", showNavigationControl: false,
  });
  // the overlay canvas sits inside OSD's canvas container so the navigator stays on top
  const overlay = document.createElement("canvas");
  overlay.style.cssText = "position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none";
  viewer.canvas.appendChild(overlay);
  const ctx = overlay.getContext("2d");

  let wanted = null;  // the slide last picked, which may still be opening
  const views = new Map();  // slide -> {bounds, rotation, flip} when it was last left in this pane
  const pane = {
    index, root, side: sideSection, part, viewer, ctx, slide: null, tool: null, tools: {},
    show, close, renderTabs, renderControls, draw, setLoading, setTool, screenScale, screenDistance, slidePoint, fieldDiameter,
  };
  root.addEventListener("pointerenter", () => { app.activePane = pane; });
  root.addEventListener("pointerdown", () => { app.activePane = pane; });

  function setLoading(text) {
    part("loading").hidden = !text;
    part("loading").textContent = text;
  }

  async function show(entry) {
    wanted = entry;
    if (!entry) return;
    if (!entry.source) {
      setLoading(`opening ${entry.name}…`);
      try {
        await openEntry(entry);
        setLoading("");
      } catch (error) {
        entry.opening = null;
        setLoading(`could not open ${entry.name}: ${error.message}`);
        return renderTabs();
      }
    }
    if (wanted !== entry) return;  // another slide was picked meanwhile
    if (entry === pane.slide) return draw();
    if (pane.slide) views.set(pane.slide, {bounds: viewer.viewport.getBounds(), rotation: viewer.viewport.getRotation(), flip: viewer.viewport.getFlip()});
    pane.tool?.reset?.();
    pane.slide = entry;
    entry.areas ??= [];
    if (index === 0) document.title = entry.name;
    renderTabs();
    for (const shown of hooks.shown) shown(pane);
    const view = views.get(entry);
    if (!linkedTo(pane)?.slide) setView(view?.rotation ?? 0, view?.flip ?? false);
    viewer.open(entry.source);
  }
  viewer.addHandler("open", () => {
    const leader = linkedTo(pane);
    if (leader?.slide) follow(leader.viewer, viewer);
    else if (views.get(pane.slide)) viewer.viewport.fitBounds(views.get(pane.slide).bounds, true);
    pane.tool?.opened?.();
  });

  // a closed slide is forgotten; the pane moves on to `next`, or empties
  function close(entry, next) {
    views.delete(entry);
    if (pane.slide !== entry) return renderTabs();
    pane.tool?.reset?.();
    pane.slide = wanted = null;
    pane.hideInfo();
    viewer.close();
    if (index === 0) document.title = app.title;
    if (!next) setTool(null);
    for (const shown of hooks.shown) shown(pane);
    draw();
    renderTabs();
    show(next);
  }

  function renderTabs() {
    part("tabs").replaceChildren(...slides.map(entry => {
      const tab = document.createElement("div");
      tab.className = entry === pane.slide ? "tab active" : "tab";
      tab.setAttribute("role", "tab");
      tab.innerHTML = `<span></span><span class="badge"></span><button title="close this slide">×</button>`;
      const [name, badge, closeButton] = tab.children;
      name.textContent = tab.title = entry.name;
      badge.textContent = hooks.badge.map(text => text(entry)).find(Boolean) ?? "";
      tab.addEventListener("click", () => pickSlide(pane, entry));
      closeButton.addEventListener("click", event => { event.stopPropagation(); closeSlide(entry); });
      return tab;
    }));
    part("tabs").querySelector(".active")?.scrollIntoView({block: "nearest", inline: "nearest"});
  }

  function renderControls() {
    part("tabs").hidden = part("tools").hidden = part("scope").hidden = !slides.length;
    part("no-slides").hidden = slides.length > 0;
    if (index === 0) document.body.classList.toggle("empty", !slides.length);
    viewer.navigator.updateSize();  // OSD sized it while hidden, at 1 × 1 px
    part("split").hidden = index > 0 || !slides.length;
    part("split").classList.toggle("active", app.split);
    part("link").hidden = !app.split;
    part("link").classList.toggle("active", app.linked);
    for (const controls of hooks.controls) controls(pane);
  }
  part("split").addEventListener("click", () => setSplit(!app.split));
  part("link").addEventListener("click", () => setLinked(!app.linked, pane));
  part("open-slide").addEventListener("click", () => { app.activePane = pane; $("slide-file").click(); });
  part("open-slide-folder").addEventListener("click", () => { app.activePane = pane; openFolder(); });
  // hide folder picking only in browsers with no folder picker at all (iPad and iPhone Safari have webkitdirectory)
  if (!window.showDirectoryPicker && !("webkitdirectory" in $("slide-folder"))) part("open-slide-folder").hidden = true;

  // rotation and mirroring are view only; OSD's r, R and f keys change them too
  function setView(rotation, flip) {
    viewer.viewport.setRotation(rotation, true);
    viewer.viewport.setFlip(flip);
    if (linkedTo(pane)) follow(viewer, linkedTo(pane).viewer);
  }
  const showView = () => {
    const degrees = Math.round(straight(viewer.viewport.getRotation()));
    part("rotation").value = degrees;
    part("rotation-value").textContent = `${degrees}°`;
    part("flip").classList.toggle("active", viewer.viewport.getFlip());
  };
  viewer.addHandler("rotate", showView);
  viewer.addHandler("flip", showView);
  part("rotation").addEventListener("input", () => setView(Number(part("rotation").value), viewer.viewport.getFlip()));
  part("rotation").addEventListener("dblclick", () => setView(0, viewer.viewport.getFlip()));
  part("flip").addEventListener("click", () => setView(viewer.viewport.getRotation(), !viewer.viewport.getFlip()));
  part("turn-left").addEventListener("click", () => setView(straight(viewer.viewport.getRotation() - 15), viewer.viewport.getFlip()));
  part("turn-right").addEventListener("click", () => setView(straight(viewer.viewport.getRotation() + 15), viewer.viewport.getFlip()));
  part("field").addEventListener("click", () => changeEyepiece({field: !eyepiece.field}));
  viewer.addHandler("update-viewport", () => {
    if (app.activePane === pane && linkedTo(pane)) follow(viewer, linkedTo(pane).viewer);
    draw();
  });

  // preset magnifications, about the view's centre; they need the slide's pixel size. An objective's power:
  // the screen from 25 cm (where the eyepiece puts its image) looks like the eyepiece, or the circle shows its field
  function fieldDiameter() { return FIELD_FILL * Math.min(viewer.canvas.clientWidth, viewer.canvas.clientHeight); }  // screen px
  const micronsPerScreenPxAtOneX = () => eyepiece.field ? eyepiece.fieldNumber * 1000 / fieldDiameter() : screenMmPerPx() * 1000 / eyepiece.power;
  const zoomScale = magnification => magnification * pane.slide.mpp / micronsPerScreenPxAtOneX();  // screen px per slide px
  for (const button of part("zoom").children) {
    button.addEventListener("click", () => {
      if (pane.slide?.mpp) viewer.viewport.zoomTo(viewer.viewport.imageToViewportZoom(zoomScale(Number(button.dataset.zoom))));
    });
  }
  const showZoom = scale => {
    for (const button of part("zoom").children) {
      button.disabled = !pane.slide.mpp;
      button.classList.toggle("active", !!pane.slide.mpp && Math.abs(scale / zoomScale(Number(button.dataset.zoom)) - 1) < 0.02);
    }
  };

  function screenScale() { const origin = toScreen(viewer, 0, 0), alongX = toScreen(viewer, 1, 0); return Math.hypot(alongX.x - origin.x, alongX.y - origin.y); }  // screen px per slide px
  function screenDistance(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]) * screenScale(); }  // between two slide px points, in screen px
  function slidePoint(position) { const point = toImage(viewer, position); return [point.x, point.y]; }

  // one tool at a time, or none: then drags pan and clicks zoom
  function setTool(name) {
    const tool = pane.tools[name] ?? null;
    if (tool !== pane.tool) pane.tool?.leave?.();
    pane.tool = tool;
    pane.applyGestures();
    for (const [other, {button = other}] of Object.entries(pane.tools)) part(button).classList.toggle("active", other === name);
    part("pan").classList.toggle("active", !tool);
    part("toolopts").hidden = !tool;
    for (const options of sideSection.querySelectorAll("[data-options]")) options.hidden = options.dataset.options !== name;
    viewer.navigator.element.parentElement.style.display = tool?.coversNavigator ? "none" : "inline-block";
    // the tool's options are in the sidebar; opening it narrows the slide, which the tool is told once it has.
    // On a phone the sheet would cover the slide, so it opens only for tools whose options must be seen
    if (tool && side.collapsed && (tool.needsSide || !phone.matches)) {
      setSideCollapsed(false);
      viewer.addOnceHandler("resize", () => { pane.tool?.resized?.(); draw(); });
    }
    tool?.enter?.();
    draw();
  }
  part("pan").addEventListener("click", () => setTool(null));
  pane.addTool = (name, tool) => {
    pane.tools[name] = tool;
    part(tool.button ?? name).addEventListener("click", () => setTool(pane.tool === tool ? null : name));
    return tool;
  };

  attachGestures(pane);
  attachInfo(pane);
  for (const [type, method] of [["canvas-press", "press"], ["canvas-drag", "drag"], ["canvas-drag-end", "dragEnd"], ["canvas-release", "release"], ["canvas-click", "click"], ["canvas-double-click", "doubleClick"]]) {
    viewer.addHandler(type, event => {
      if (pane.tool?.draws && fingerOnly(pane, event)) return;
      pane.tool?.[method]?.(event);
    });
  }

  // everything over the slide: the page's overlays, the microscope field (the slide outside a centred circle dimmed), then the tool's marks
  let cursorText = "", zoomText = "";
  const showStatus = () => { part("status").textContent = [cursorText, zoomText].filter(Boolean).join("  ·  "); };
  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const width = viewer.canvas.clientWidth, height = viewer.canvas.clientHeight;
    if (overlay.width !== width * dpr || overlay.height !== height * dpr) [overlay.width, overlay.height] = [width * dpr, height * dpr];
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    part("field").classList.toggle("active", eyepiece.field);
    const {slide} = pane;
    if (!slide || !width || !viewer.world.getItemCount()) return;

    // slide px -> device px
    const origin = toScreen(viewer, 0, 0), alongX = toScreen(viewer, 1, 0), alongY = toScreen(viewer, 0, 1);
    const scale = Math.hypot(alongX.x - origin.x, alongX.y - origin.y);
    const toDevice = new DOMMatrix([(alongX.x - origin.x) * dpr, (alongX.y - origin.y) * dpr, (alongY.x - origin.x) * dpr, (alongY.y - origin.y) * dpr, origin.x * dpr, origin.y * dpr]);
    const view = {ctx, dpr, width, height, scale, toDevice, ...onScreen(viewer)};
    for (const drawOverlay of hooks.overlay) drawOverlay(pane, view);
    if (eyepiece.field && !pane.tool?.coversNavigator) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const shade = new Path2D();
      shade.rect(0, 0, width, height);
      shade.arc(width / 2, height / 2, fieldDiameter() / 2, 0, 2 * Math.PI);
      ctx.fillStyle = "rgba(0, 0, 0, 0.4)";
      ctx.fill(shade, "evenodd");
      ctx.beginPath();
      ctx.arc(width / 2, height / 2, fieldDiameter() / 2, 0, 2 * Math.PI);
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.3)";
      ctx.stroke();
    }
    ctx.setTransform(toDevice);
    pane.tool?.draw?.(view);

    zoomText = slide.mpp ? `${(scale * micronsPerScreenPxAtOneX() / slide.mpp).toFixed(1)}×` : `${scale.toFixed(2)} screen px/px`;
    if (slide.mpp && eyepiece.field) zoomText += `, field ⌀ ${micronsText(+(fieldDiameter() * slide.mpp / scale).toPrecision(2))}`;
    showZoom(scale);
    showStatus();
    pane.showInfo(scale);
  }

  new OpenSeadragon.MouseTracker({
    element: viewer.container,
    moveHandler: event => {
      if (!pane.slide || !viewer.world.getItemCount()) return;
      const point = toImage(viewer, event.position);
      pane.tool?.move?.(event, [point.x, point.y]);
      cursorText = `x ${Math.round(point.x)}  y ${Math.round(point.y)} px`;
      showStatus();
    },
    leaveHandler: () => pane.tool?.pointerLeft?.(),
  });

  panes[index] = pane;
  for (const setUp of hooks.pane) setUp(pane);
  setTool(null);
  renderControls();
  return pane;
}

// keys go to the pane with a tool on, the one last pointed at first; typing in a name or a size is left alone
window.addEventListener("keydown", event => {
  if (event.target.matches?.("input[type=text]")) return;
  const pane = [app.activePane, ...panes].find(pane => pane?.tool);
  if (!pane?.tool.key?.(event)) return;
  event.preventDefault();
  event.stopPropagation();
}, true);
