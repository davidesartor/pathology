import {openTIFF} from "./tiff.js";
import {openMRXS} from "./mrxs.js";

// a slide entry is {name, file} or {name, mrxs}; it is listed at once, and read when first shown, which adds what its reader returns:
// {width, height, mpp, metadata, associated, background, source, drawRegion, ...}
export const isTIFF = name => /\.(tiff?|btf|tf8|svs)$/i.test(name);
export const slideName = file => file.name.replace(/\.[^.]+$/, "").replace(/\.ome$/i, "");
export const openEntry = entry => entry.opening ??= (entry.mrxs ? openMRXS(entry.mrxs) : openTIFF(entry.file)).then(opened => Object.assign(entry, opened));
// an MRXS slide is the folder holding Slidedat.ini, named after it; the .mrxs file beside that folder is not needed
export const hasSlidedat = files => files.some(file => file.name.toLowerCase() === "slidedat.ini");
export const mrxsEntry = (name, files) => ({name, mrxs: new Map(files.map(file => [file.name.toLowerCase(), file]))});

// the files directly inside a folder, given as a handle (Chrome's pickers and drops) or as an entry (drops elsewhere)
export const handleFiles = async folder => { const files = []; for await (const entry of folder.values()) if (entry.kind === "file") files.push(await entry.getFile()); return files; };
const entryFile = entry => new Promise((resolve, reject) => entry.file(resolve, reject));
async function folderEntries(folder) {
  const reader = folder.createReader(), entries = [];
  for (let batch; (batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))).length;) entries.push(...batch);
  return entries;
}
const folderFiles = async folder => Promise.all((await folderEntries(folder)).filter(entry => entry.isFile).map(entryFile));
const holdsSlidedat = folder => folder.getFileHandle("Slidedat.ini").then(() => true, () => false);

// a picked folder's slide files and MRXS slides: itself if it is an MRXS folder, and those directly inside it
export async function pickedFolder(folder) {
  const [files, mrxs] = [[], []];
  for await (const entry of folder.values()) {
    if (entry.kind === "file" && /\.(tiff?|btf|tf8|svs|mrxs)$/i.test(entry.name) || entry.name.toLowerCase() === "slidedat.ini") files.push(await entry.getFile());
    else if (entry.kind === "directory" && await holdsSlidedat(entry)) mrxs.push(mrxsEntry(entry.name, await handleFiles(entry)));
  }
  if (hasSlidedat(files)) mrxs.push(mrxsEntry(folder.name, await handleFiles(folder)));  // the MRXS folder itself was picked
  return {name: folder.name, files, mrxs};
}
// the same from a folder input's files, which come with their paths
export function inputFolder(files) {
  const folderOf = file => file.webkitRelativePath.split("/").slice(0, -1).join("/");
  const mrxs = Object.entries(Object.groupBy(files, folderOf)).filter(([, files]) => hasSlidedat(files)).map(([folder, files]) => mrxsEntry(folder.split("/").pop(), files));
  return {name: files[0].webkitRelativePath.split("/")[0], files, mrxs};
}
// a dropped folder's files and MRXS slides, read through its handle where there is one: on a page opened from a file Chrome refuses the older entry API
export async function droppedFolder(handle, entry) {
  if (handle?.kind !== "directory") {
    const files = await folderFiles(entry);
    if (hasSlidedat(files)) return {name: entry.name, files, mrxs: [mrxsEntry(entry.name, files)]};
    const mrxs = [];
    for (const inner of await folderEntries(entry)) {
      if (!inner.isDirectory) continue;
      const innerFiles = await folderFiles(inner);
      if (hasSlidedat(innerFiles)) mrxs.push(mrxsEntry(inner.name, innerFiles));
    }
    return {name: entry.name, files, mrxs};
  }
  const files = await handleFiles(handle);
  if (hasSlidedat(files)) return {name: handle.name, files, mrxs: [mrxsEntry(handle.name, files)]};
  const mrxs = [];
  for await (const inner of handle.values())
    if (inner.kind === "directory" && await holdsSlidedat(inner)) mrxs.push(mrxsEntry(inner.name, await handleFiles(inner)));
  return {name: handle.name, files, mrxs};
}
