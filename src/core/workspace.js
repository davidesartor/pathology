import {$} from "./dom.js";
import {slides, panes, app, hooks, otherPane, linkedTo} from "./state.js";
import {slideName, looseSlides, isLooseSlide, handleFolder, entryFolder, folderSlides, inputFolderSlides} from "./slides.js";

// the slides opened, which pane shows which, and how slides get in: file pickers, folder pickers and drops

export const follow = (source, target) => {
  target.viewport.setFlip(source.viewport.getFlip());
  if (target.viewport.getRotation(true) !== source.viewport.getRotation(true)) target.viewport.setRotation(source.viewport.getRotation(true), true);
  target.viewport.zoomTo(source.viewport.getZoom(true), null, true);
  target.viewport.panTo(source.viewport.getCenter(true), true);
};

export function listSlides() {
  slides.sort((a, b) => a.name.localeCompare(b.name, undefined, {numeric: true}));
  for (const pane of panes) {
    pane.renderTabs();
    pane.renderControls();
  }
}

const leadingNumber = name => name.match(/^\d+/)?.[0];
// the slide a second pane starts on: the first one's counterpart (1_norm -> 1_unnorm), else the next slide
function counterpart(entry) {
  const number = leadingNumber(entry.name);
  const sameNumber = slides.find(other => other !== entry && leadingNumber(other.name) === number);
  return number && sameNumber ? sameNumber : slides[(slides.indexOf(entry) + 1) % slides.length] ?? entry;
}
// linked, the other pane follows to the same slide number, e.g. 1_norm | 1_unnorm -> 2_norm | 2_unnorm
export function pickSlide(pane, entry) {
  const other = linkedTo(pane), number = leadingNumber(entry.name);
  const sameNumber = number && other?.slide && slides.find(({name}) => name === other.slide.name.replace(/^\d+/, number));
  pane.show(entry);
  if (sameNumber) other.show(sameNumber);
}

export function setSplit(on) {
  app.split = on;
  document.body.classList.toggle("split", on);
  panes[1].root.hidden = panes[1].side.hidden = !on;
  if (!on) {
    panes[1].setTool(null);
    app.activePane = panes[0];
  }
  panes.forEach(pane => pane.renderControls());
  if (on && !panes[1].slide && panes[0].slide) panes[1].show(counterpart(panes[0].slide));
}
export function setLinked(on, leader) {
  app.linked = on;
  panes.forEach(pane => pane.renderControls());
  if (on && otherPane(leader).slide) follow(leader.viewer, otherPane(leader).viewer);
  panes.forEach(pane => pane.draw());
}

export function closeSlide(entry) {
  if (hooks.closing.some(allow => allow(entry) === false)) return;
  const index = slides.indexOf(entry);
  slides.splice(index, 1);
  const next = slides[Math.min(index, slides.length - 1)];
  if (!slides.length) setSplit(false);
  for (const pane of panes) pane.close(entry, next);
  for (const closed of hooks.closed) closed(entry);
  listSlides();
}

// `from` names the folder or file the files came from, for the note when none of them is a slide
export function addSlideFiles(files, from, entries = [], pane = app.activePane) {
  const added = [...looseSlides(files, entries, !!from), ...entries];
  if (!added.length) {
    const mrxs = files.find(file => /\.mrxs$/i.test(file.name));
    pane.setLoading(from || mrxs ? (mrxs ? `an MRXS slide is a folder: use Open folder on the folder holding ${mrxs.name} and its ${slideName(mrxs)} folder` : `no TIFF, SVS, NDPI, SCN, BIF, SVSlide, CZI, VSI, MRXS, VMS, VMU or DICOM slides in ${from}`) : "");
    return;
  }
  for (const entry of added) {
    const index = slides.findIndex(({name}) => name === entry.name);  // reopening replaces, and keeps what was drawn on the slide
    if (index >= 0) {
      const before = slides.splice(index, 1, entry)[0];
      entry.areas = before.areas;
      for (const replaced of hooks.replaced) replaced(before, entry);
      for (const other of panes) if (other.slide === before) other.close(before, entry);
    } else slides.push(entry);
  }
  listSlides();
  const [first] = added.map(({name}) => name).sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
  return pane.show(slides.find(({name}) => name === first));
}

$("slide-file").addEventListener("change", () => {
  const files = [...$("slide-file").files];
  $("slide-file").value = "";
  addSlideFiles(files);
});
export async function openFolder() {
  if (!window.showDirectoryPicker) return $("slide-folder").click();
  try {
    const folder = await folderSlides(handleFolder(await showDirectoryPicker()));
    addSlideFiles(folder.files, folder.name, folder.entries);
  } catch (error) {
    if (error.name !== "AbortError") $("slide-folder").click();
  }
}
$("slide-folder").addEventListener("change", async () => {
  const files = [...$("slide-folder").files];
  $("slide-folder").value = "";
  if (!files.length) return;
  const folder = await inputFolderSlides(files);
  addSlideFiles(folder.files, folder.name, folder.entries);
});

// drag and drop: slide files, folders of slides, or MRXS folders, into the pane they are dropped on
const paneAt = (x, y) => panes.find(pane => { const rect = pane.root.getBoundingClientRect(); return !pane.root.hidden && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom; }) ?? panes[0];
window.addEventListener("dragenter", event => { if (event.dataTransfer.types.includes("Files")) $("drop").hidden = false; });
window.addEventListener("dragover", event => event.preventDefault());
$("drop").addEventListener("dragleave", () => { $("drop").hidden = true; });
// handled on the whole page, not only on the overlay: Safari on the iPad may not say a drag holds files until the drop
window.addEventListener("drop", async event => {
  event.preventDefault();
  $("drop").hidden = true;
  const pane = paneAt(event.clientX, event.clientY);
  // every item must be read before the first await, after which the drop data is gone
  const dropped = [...event.dataTransfer.items].map(item => [item.getAsFileSystemHandle?.().catch(() => null), item.webkitGetAsEntry?.(), item.getAsFile()]);
  const isSlide = ([, , file]) => file && isLooseSlide(file.name);
  const withFolders = dropped.some(([, entry]) => entry?.isDirectory);
  // slides first, so what is dropped with a slide lands on it
  const files = dropped.filter(isSlide).map(([, , file]) => file);
  if (files.length) await addSlideFiles(files, undefined, [], pane);
  for (const [handlePromise, entry, file] of dropped.filter(item => !isSlide(item))) {
    const handle = await handlePromise;
    // a dropped folder is read through its handle where there is one: on a page opened from a file Chrome refuses the older entry API
    const folder = entry?.isDirectory ? await folderSlides(handle?.kind === "directory" ? handleFolder(handle) : entryFolder(entry)) : null;
    const taken = async () => { for (const take of hooks.dropped) if (await take({handle, folder, file}, pane)) return true; return false; };
    if (folder && (folder.files.some(file => isLooseSlide(file.name)) || folder.entries.length)) addSlideFiles(folder.files, folder.name, folder.entries, pane);
    else if (file && /\.mrxs$/i.test(file.name)) { if (!withFolders) addSlideFiles([file], file.name, [], pane); }  // else its folder was dropped with it
    else if (await taken()) continue;
    else if (folder) addSlideFiles(folder.files, folder.name, folder.entries, pane);
    else if (file && !withFolders) addSlideFiles([file], file.name, [], pane);
  }
});
