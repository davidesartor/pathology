import {panes, redraw} from "../core/state.js";
import {onScreen} from "../core/geometry.js";
import {newLayer, layersOf, layersChanged, addFeatures, clearNuclei} from "./layers.js";
import {shownRings, hashText} from "./regions.js";
import {MODELS, BLOCK_READ, jobs, session, setModelStatus, modelSession, readRegion, predictImage, inWorker, stored, store} from "./runtime.js";

// detecting nuclei: a run covers the ROIs and annotations shown on a pane's slide, or else its view, block by block into a new layer;
// one runs at a time, and the others queue. Blocks done are kept in the browser, so a run stopped or repeated resumes
const PREVIEW_MARGIN = 64;  // model px below a preview band whose nuclei wait for the next band
const duration = seconds => seconds < 90 ? `${Math.round(seconds)} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${(seconds / 3600).toFixed(1)} h`;
const renderAllTabs = () => panes.forEach(pane => pane.renderTabs());

function detectionRings(pane) {
  const rings = shownRings(layersOf(pane.slide));
  if (rings.length) return rings;
  const {topLeft, bottomRight} = onScreen(pane.viewer), {width, height} = pane.slide;
  const [x0, y0] = [Math.max(0, Math.round(topLeft.x)), Math.max(0, Math.round(topLeft.y))];
  const [x1, y1] = [Math.min(width, Math.round(bottomRight.x)), Math.min(height, Math.round(bottomRight.y))];
  return x1 > x0 && y1 > y0 ? [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]] : [];
}

function queueDetection(pane) {
  const slide = pane.slide, checkpoint = pane.part("model").value, model = MODELS.checkpoints[checkpoint], views = model.kind === "cellvit" ? 1 : Number(pane.part("views").value);
  const rings = detectionRings(pane);
  if (!rings.length) return setModelStatus("the view is outside the slide");
  if (!slide.inferenceMpp) return setModelStatus("this slide does not say its resolution (microns per pixel), which the model needs");
  const {blocks, depths} = regionBlocks(rings);
  if (!blocks.length) return setModelStatus("the regions are empty");

  const layer = newLayer(`${model.label} nuclei`, slide);
  layer.featureParts = [];
  layer.fileName = `${slide.name}_${checkpoint}.geojson`;
  layer.queued = true;
  // removing the layer stops its run, or takes it out of the queue
  layer.cancel = () => {
    if (layer.running) jobs.running.stop = true;
    if (layer.queued) jobs.queue.splice(jobs.queue.findIndex(job => job.layer === layer), 1);
  };
  jobs.queue.push({layer, slide, checkpoint, model, views, rings, blocks, depths, stop: false});
  layersChanged();
  renderAllTabs();
  if (jobs.running) setModelStatus(`queued: ${jobs.queue.length} run${jobs.queue.length > 1 ? "s" : ""} waiting for ${jobs.running.slide.name}`);
  else runQueue();
}

async function runQueue() {
  while (jobs.queue.length) {
    jobs.running = jobs.queue.shift();
    jobs.running.layer.queued = false;
    await detectNuclei(jobs.running);
  }
  jobs.running = null;
  renderAllTabs();
}

async function detectNuclei({layer, slide: forSlide, checkpoint, model, views, rings, blocks, depths}) {
  layer.preview = {classes: new Map(), slide: forSlide};
  layer.running = true;
  layersChanged();
  renderAllTabs();
  const wakeLock = await navigator.wakeLock?.request("screen").catch(() => null);
  const runKey = `${forSlide.name}|${checkpoint}|${views}|probs|${hashText(JSON.stringify(rings))}`;
  const clearPreview = () => {
    layer.preview.nuclei = null;
    for (const cls of layer.preview.classes.values()) clearNuclei(cls);
  };
  const addBlock = json => {
    if (json.length > 2) layer.featureParts.push(json.slice(1, -1));
    addFeatures(layer, JSON.parse(json));
    layersChanged();
  };

  const outSize = roundHalfEven(BLOCK_READ * forSlide.inferenceMpp / model.mpp);
  const crop = model.crop ?? CROP, tilesPerRow = Math.ceil(outSize / crop);
  let started, tilesDone = 0, tilesToDo = 0, pending = Promise.resolve(), previewBusy = false;
  const progress = index => {
    const elapsed = (performance.now() - started) / 1000, left = tilesDone ? elapsed / tilesDone * (tilesToDo - tilesDone) : NaN;
    const percent = Math.floor(100 * tilesDone / tilesToDo);
    if (percent !== jobs.running.percent) { jobs.running.percent = percent; renderAllTabs(); }
    setModelStatus(`${forSlide.name}: block ${index + 1} of ${blocks.length}, ${percent}% done${tilesDone ? `, about ${duration(left)} left (${(tilesDone / elapsed).toFixed(1)} tiles/s, ${session?.half ? "float16" : "float32"})` : ""}. Keep this browser tab open.${jobs.queue.length ? ` ${jobs.queue.length} more queued.` : ""}${session?.gpu === false ? " This browser has no WebGPU, so the model runs on the processor and is very slow: use a recent Chrome, Edge or Safari." : ""}`);
  };
  try {
    const {head} = await modelSession(checkpoint);
    started = performance.now();
    const cached = await Promise.all(blocks.map(({x, y, ring}) => stored("blocks", `${runKey}|${x},${y}|${rings.indexOf(ring)}`)));
    // only tiles that can hold the regions' nuclei are run
    const blockTiles = blocks.map(({x, y, ring}, index) => cached[index] === undefined ? regionTiles({x, y, scale: BLOCK_READ / outSize, ring, rings, depths}, outSize, outSize, crop) : []);
    tilesToDo = blockTiles.reduce((sum, tiles) => sum + tiles.length, 0) * views;
    for (const [index, {x, y, ring}] of blocks.entries()) {
      if (cached[index] !== undefined) { addBlock(cached[index]); continue; }
      progress(index);
      const slideRGB = await readRegion(forSlide, x - CONTEXT, y - CONTEXT, BLOCK_READ);
      const rgb = await inWorker("resample", {rgb: slideRGB, width: BLOCK_READ, height: BLOCK_READ, outWidth: outSize, outHeight: outSize}, [slideRGB.buffer]);

      // while the block runs, nuclei in its finished rows of tiles are previewed, band by band; the block's result replaces them
      let nextTile = 0, previewedRows = 0;
      const preview = maps => {
        const doneRows = Math.floor(nextTile / tilesPerRow) * crop, keepRows = doneRows - PREVIEW_MARGIN;
        if (previewBusy || doneRows >= outSize || keepRows - previewedRows < crop) return;
        const firstRow = Math.max(0, previewedRows - PREVIEW_MARGIN);
        // maps hold one or more values per pixel, or per PATCH-px token (pixel- or token-major), so each is cut at its own stride
        const band = Object.fromEntries(Object.entries(maps).map(([name, map]) => {
          const side = name === "tokens" ? PATCH : 1, cols = Math.ceil(outSize / side), stride = map.length / cols ** 2;
          return [name, map.slice(Math.floor(firstRow / side) * cols * stride, Math.ceil(doneRows / side) * cols * stride)];
        }));
        const toSlide = row => y - CONTEXT + row * BLOCK_READ / outSize;
        const block = {...band, width: outSize, height: doneRows - firstRow, x, y, scale: BLOCK_READ / outSize, ring, rings, depths, firstRow, keepFrom: toSlide(previewedRows), keepTo: toSlide(keepRows)};
        previewedRows = keepRows;
        previewBusy = true;
        inWorker("nuclei", {block, model, head}, Object.values(band).map(map => map.buffer)).then(json => {
          addFeatures(layer.preview, JSON.parse(json));
          redraw();
        }).catch(() => {}).finally(() => { previewBusy = false; });
      };
      const maps = await predictImage(rgb, outSize, outSize, views, blockTiles[index], (count, next, maps) => {
        tilesDone += count * views;
        nextTile = next;
        progress(index);
        preview(maps);
      });

      // post-processing overlaps the next block's prediction
      await pending;
      const block = {...maps, width: outSize, height: outSize, x, y, scale: BLOCK_READ / outSize, ring, rings, depths};
      pending = inWorker("nuclei", {block, model, head}, Object.values(maps).map(map => map.buffer)).then(json => {
        store("blocks", `${runKey}|${x},${y}|${rings.indexOf(ring)}`, json);
        clearPreview();
        if (!layer.removed) addBlock(json);
      });
    }
    await pending;
    const count = [...layer.classes.values()].reduce((sum, cls) => sum + (cls.halo ? 0 : cls.count), 0);
    setModelStatus(`${forSlide.name}: found ${count.toLocaleString()} nuclei in ${duration((performance.now() - started) / 1000)}. Save them with ⤓ next to the layer name.`);
  } catch (error) {
    await pending.catch(() => {});
    setModelStatus(jobs.running.stop ? `${forSlide.name}: stopped. Blocks already done are kept: running again on the same regions resumes.` : `${forSlide.name}: detection failed: ${error.message}`);
  } finally {
    delete layer.preview;
    redraw();
    layer.running = false;
    wakeLock?.release();
    layersChanged();
  }
}

// a slide's tab shows its run's progress
export const detectionBadge = entry => {
  const job = [jobs.running, ...jobs.queue].find(job => job?.slide === entry);
  return job === jobs.running && job ? `${job.percent ?? 0}%` : job ? "queued" : "";
};
export const detecting = () => !!jobs.running || jobs.queue.length > 0;

// each pane's Detect nuclei card runs on its own slide
export function wireDetection(pane) {
  const model = pane.part("model"), views = pane.part("views");
  for (const [checkpoint, {label}] of Object.entries(MODELS.checkpoints)) model.append(new Option(label, checkpoint));
  if ("puma_convnextv2_base" in MODELS.checkpoints) model.value = "puma_convnextv2_base";
  // CellViT's HV maps are not averaged over flipped views, so it runs one
  const updateViews = () => { views.disabled = MODELS.checkpoints[model.value]?.kind === "cellvit"; };
  model.addEventListener("change", updateViews);
  updateViews();
  pane.part("run-model").addEventListener("click", () => queueDetection(pane));
}
export function showDetection(pane) {
  pane.part("detect").hidden = !pane.slide || !pane.part("model").options.length;
}
// a slide opened again keeps its runs
export function moveDetection(before, entry) {
  for (const job of [jobs.running, ...jobs.queue]) if (job?.slide === before) job.slide = entry;
}
