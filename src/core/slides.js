import {openTIFF} from "./tiff.js";
import {openNDPI} from "./ndpi.js";
import {openMRXS} from "./mrxs.js";
import {openDICOM} from "./dicom.js";
import {openVMS} from "./vms.js";
import {openSakura} from "./sakura.js";
import {openCZI} from "./czi.js";
import {isVSI, openVSI} from "./vsi.js";

// a slide entry is {name} with what its kind is read from: {file} (TIFF-like single files), {mrxs}, {dicom}, {vms, index} or {vsi, stacks}.
// It is listed at once, and read when first shown, which adds what its reader returns:
// {width, height, mpp, metadata, associated, background, source, drawRegion, ...}
export const isTIFF = name => /\.(tiff?|btf|tf8|svs|ndpi|scn|bif|svslide|czi)$/i.test(name);  // TIFF-like single files
export const slideName = file => file.name.replace(/\.[^.]+$/, "").replace(/\.ome$/i, "");
const fileReader = name => /\.ndpi$/i.test(name) ? openNDPI : /\.svslide$/i.test(name) ? openSakura : /\.czi$/i.test(name) ? openCZI : openTIFF;
const read = entry => entry.vsi ? openVSI(entry.vsi, entry.stacks) : entry.mrxs ? openMRXS(entry.mrxs) : entry.dicom ? openDICOM(entry.dicom)
  : entry.vms ? openVMS(entry.vms, entry.index) : fileReader(entry.file.name)(entry.file);
export const openEntry = entry => entry.opening ??= read(entry).then(opened => Object.assign(entry, opened));

// an MRXS slide is the folder holding Slidedat.ini, named after it; the .mrxs file beside that folder is not needed
const hasSlidedat = files => files.some(file => file.name.toLowerCase() === "slidedat.ini");
const mrxsEntry = (name, files) => ({name, mrxs: new Map(files.map(file => [file.name.toLowerCase(), file]))});
// a DICOM slide is the folder holding its .dcm files, named after it
export const isDICOM = name => /\.dcm$/i.test(name);
const dicomEntry = (name, files) => ({name, dicom: files.filter(file => isDICOM(file.name))});
// a Hamamatsu VMS or VMU slide is its index file and the images it names, in one folder
export const isVMS = name => /\.(vms|vmu)$/i.test(name);
const vmsEntry = (index, files) => ({name: slideName(index), index, vms: new Map(files.map(file => [file.name.toLowerCase(), file]))});
// the slide a folder's own files make, if any: MRXS (Slidedat.ini), Hamamatsu VMS/VMU (an index file) or DICOM (.dcm files)
const folderSlide = (name, files) => hasSlidedat(files) ? mrxsEntry(name, files) : files.some(file => isVMS(file.name)) ? vmsEntry(files.find(file => isVMS(file.name)), files)
  : files.some(file => isDICOM(file.name)) ? dicomEntry(name, files) : null;

// files picked or dropped on their own, as slide entries: each TIFF-like file and .vsi file is one; DICOM files are one slide,
// named for what their names share, and so are a VMS or VMU slide's. `known` are entries found already, whose .vsi files are theirs
export function looseSlides(files, known = [], inFolder = false) {
  const tiffs = files.filter(file => isTIFF(file.name)).map(file => ({name: slideName(file), file}));
  const vsis = files.filter(file => isVSI(file.name) && !known.some(entry => entry.vsi === file)).map(vsi => ({name: slideName(vsi), vsi, stacks: []}));
  return [...tiffs, ...(inFolder ? [] : looseSeries(files)), ...vsis];
}
function looseSeries(files) {
  if (files.some(file => isVMS(file.name))) return files.filter(file => isVMS(file.name)).map(index => vmsEntry(index, files));  // a VMS slide's files, picked together
  const names = files.filter(file => isDICOM(file.name)).map(slideName);
  if (!names.length) return [];
  let shared = names[0];
  for (const name of names) while (!name.startsWith(shared)) shared = shared.slice(0, -1);
  return [dicomEntry(shared.replace(/[\s._-]+$/, "") || names[0], files)];
}
export const isLooseSlide = name => isTIFF(name) || isDICOM(name) || isVMS(name) || isVSI(name);

// a folder is {name, files(), folders()}, whether read through a handle (Chrome's pickers and drops), an entry (drops elsewhere)
// or the paths of files picked with a folder input
const handleFiles = async folder => { const files = []; for await (const entry of folder.values()) if (entry.kind === "file") files.push(await entry.getFile()); return files; };
export const handleFolder = handle => ({
  name: handle.name, files: () => handleFiles(handle),
  async folders() { const found = []; for await (const inner of handle.values()) if (inner.kind === "directory") found.push(handleFolder(inner)); return found; },
});
const entryFile = entry => new Promise((resolve, reject) => entry.file(resolve, reject));
async function folderEntries(folder) {
  const reader = folder.createReader(), entries = [];
  for (let batch; (batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))).length;) entries.push(...batch);
  return entries;
}
export const entryFolder = entry => ({
  name: entry.name,
  files: async () => Promise.all((await folderEntries(entry)).filter(inner => inner.isFile).map(entryFile)),
  folders: async () => (await folderEntries(entry)).filter(inner => inner.isDirectory).map(entryFolder),
});
// the folder at `path` among files picked with their relative paths
const pathFolder = (files, path) => ({
  name: path.split("/").pop(),
  files: async () => files.filter(file => file.webkitRelativePath === `${path}/${file.name}`),
  folders: async () => [...new Set(files.map(file => file.webkitRelativePath).filter(relative => relative.startsWith(`${path}/`))
    .map(relative => relative.slice(path.length + 1).split("/")).filter(parts => parts.length > 1).map(([name]) => name))].map(name => pathFolder(files, `${path}/${name}`)),
});

// a folder's VSI slides: its .vsi files, each with the frame_*.ets files in its _name_/stack* folders (sorted by name, as Bio-Formats lists them)
async function vsiSlides(folder, files) {
  const indexes = files.filter(file => isVSI(file.name));
  if (!indexes.length) return [];
  const folders = await folder.folders();
  return Promise.all(indexes.map(async vsi => {
    const pixels = folders.find(inner => inner.name === `_${slideName(vsi)}_`), stacks = [];
    for (const stack of pixels ? (await pixels.folders()).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : []) {
      const frame = (await stack.files()).find(file => /^frame_.*\.ets$/i.test(file.name));
      if (frame) stacks.push([stack.name, frame]);
    }
    return {name: slideName(vsi), vsi, stacks};
  }));
}

// what a picked or dropped folder holds: its files, and the slides that are folders or need them, {name, files, entries}:
// the folder itself if its files make a slide, its VSI slides, and the same of the folders directly inside it
export async function folderSlides(folder) {
  const files = await folder.files();
  const entries = [folderSlide(folder.name, files), ...await vsiSlides(folder, files)];
  for (const inner of await folder.folders()) {
    const innerFiles = await inner.files();
    entries.push(folderSlide(inner.name, innerFiles), ...await vsiSlides(inner, innerFiles));
  }
  return {name: folder.name, files, entries: entries.filter(Boolean)};
}
// the same from a folder input's files, which come with their paths: every folder among them is looked at, however deep
export async function inputFolderSlides(files) {
  const folderOf = file => file.webkitRelativePath.split("/").slice(0, -1).join("/");
  const groups = Object.entries(Object.groupBy(files, folderOf));
  const entries = groups.map(([path, inner]) => folderSlide(path.split("/").pop(), inner)).filter(Boolean);
  for (const [path, inner] of groups) entries.push(...await vsiSlides(pathFolder(files, path), inner));
  return {name: files[0].webkitRelativePath.split("/")[0], files, entries};
}
