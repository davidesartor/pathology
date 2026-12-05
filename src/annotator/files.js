import {$, sleep} from "../core/dom.js";
import {app} from "../core/state.js";
import {WATCH_INTERVAL_MS, stem, isGeoJSON, newLayer, layersOf, addFeatures, layersChanged} from "./layers.js";
import {STREAM_BYTES, readFeatures, streamFeatures, isRegionsOnly, regionRings} from "./geojson.js";
import {addROIs} from "./roi.js";

// GeoJSON files as layers of a pane's slide: one layer per file, one per folder (watched where the browser gives folder handles)

// merge every GeoJSON among files into one layer
export async function addLayer(pane, name, files) {
  files = files.filter(file => isGeoJSON(file.name)).sort((a, b) => a.name.localeCompare(b.name));
  if (!files.length) return;
  const slide = pane.slide;  // the pane may show another by the time the files are read
  if (!slide) return pane.setLoading("open a slide first, then add its GeoJSON");
  const layer = newLayer(name, slide), drop = () => layersOf(slide).splice(layersOf(slide).indexOf(layer), 1);
  pane.setLoading(`loading ${name}…`);
  try {
    for (const [index, file] of files.entries()) {
      if (file.size < STREAM_BYTES) {
        const features = await readFeatures(file);
        // a file of regions only, such as saved ROIs, joins the slide's ROIs instead
        if (files.length === 1 && isRegionsOnly(features)) {
          drop();
          addROIs(slide, regionRings(features));
          return pane.setLoading("");
        }
        addFeatures(layer, features);
        continue;
      }
      for await (const [features, fraction] of streamFeatures(file)) {
        addFeatures(layer, features);
        pane.setLoading(`loading ${name}… ${Math.round(100 * (index + fraction) / files.length)}%`);
      }
    }
    pane.setLoading("");
    // a file of dots only is the slide's dots, to place more on, unless it has some already
    const classes = [...layer.classes.values()];
    if (classes.length && classes.every(cls => cls.dots) && !layersOf(slide).some(other => other.dotTool)) Object.assign(layer, {dotTool: true, saved: true});
  } catch (error) {
    drop();
    pane.setLoading(`could not load ${name}: ${error.message}`);
  }
  layersChanged();
}

// a folder is re-listed every few seconds, and GeoJSON files new since are added to its layer; listFolder gives [{name, file}]
const version = file => `${file.size}:${file.lastModified}`;
async function watchFolder(pane, layer, listFolder) {
  layer.watched = true;
  layersChanged();
  while (!layer.removed) {
    let fresh;
    try {
      fresh = (await listFolder()).filter(({name, file}) => isGeoJSON(name) && !layer.files.has(name) && layer.failed?.get(name) !== version(file));
    } catch (error) {
      pane.setLoading(`stopped watching ${layer.name}: ${error.message}`);
      layer.watched = false;
      return layersChanged();
    }
    for (const {name, file} of fresh.sort((a, b) => a.name.localeCompare(b.name))) {
      try {
        if (file.size < STREAM_BYTES) addFeatures(layer, await readFeatures(file));
        else for await (const [features] of streamFeatures(file)) addFeatures(layer, features);
        layer.files.add(name);
      } catch {
        (layer.failed ??= new Map()).set(name, version(file));  // a file being replaced is retried once it changes
      }
    }
    if (fresh.length) layersChanged();
    await sleep(WATCH_INTERVAL_MS);
  }
}

// a folder picked or dropped as a handle (Chrome)
async function watchFolderHandle(pane, folder) {
  if (!pane.slide) return;
  const listFolder = async () => {
    const files = [];
    for await (const entry of folder.values())
      if (entry.kind === "file") files.push({name: entry.name, file: await entry.getFile()});
    return files;
  };
  await watchFolder(pane, newLayer(folder.name, pane.slide), listFolder);
}

// the pickers are the page's; what is picked goes to the pane whose button was pressed
export function wireFiles(pane) {
  pane.part("add-files").addEventListener("click", () => { app.activePane = pane; $("files").click(); });
  pane.part("add-folder").addEventListener("click", async () => {
    app.activePane = pane;
    if (!window.showDirectoryPicker) return $("folder").click();
    try {
      watchFolderHandle(pane, await showDirectoryPicker());
    } catch (error) {
      if (error.name !== "AbortError") $("folder").click();
    }
  });
}
$("files").addEventListener("change", async () => {
  const files = [...$("files").files], pane = app.activePane;
  $("files").value = "";
  for (const file of files) await addLayer(pane, stem(file.name), [file]);
});
$("folder").addEventListener("change", async () => {
  const files = [...$("folder").files];
  $("folder").value = "";
  if (files.length) await addLayer(app.activePane, files[0].webkitRelativePath.split("/")[0], files);
});

// dropped on a pane, with the same one layer per file or folder; slides and folders of slides have been taken already
export async function takeDropped({handle, folder, file}, pane) {
  if (handle?.kind === "directory") watchFolderHandle(pane, handle);
  else if (folder) await addLayer(pane, folder.name, folder.files);
  else if (file && isGeoJSON(file.name)) await addLayer(pane, stem(file.name), [file]);
  else return false;
  return true;
}
