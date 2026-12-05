import {decodeJPEGXR} from "./codecs.js";
import {metadataRows} from "./metadata.js";
import {childText, pyramidSource, readLevel, regionReader, xmlDocument} from "./pyramid.js";

// Zeiss CZI: a file of segments. Its directory lists every subblock (a tile of one pyramid level, or of a scene's mosaic) with its place
// on the slide, its stored size, compression and pixel type; the metadata XML gives the slide's size and scale, and attachments hold the
// label, overview and thumbnail photos, as JPEGs or as CZIs of their own. Only the first channel, focal plane and time point are read.
// The layout follows OpenSlide's zeiss reader
export const CZI_TILE_CACHE = 64;
export const CZI_PIXEL_TYPES = {0: "Gray8", 1: "Gray16", 3: "Bgr24", 4: "Bgr48", 9: "Bgra32"};
export const CZI_COMPRESSIONS = {0: "uncompressed", 1: "JPEG", 4: "JPEG XR", 5: "Zstandard", 6: "Zstandard"};
export const cziText = (view, at, length) => new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset + at, length)).replace(/\0.*$/s, "");
// the subblocks of the CZI that starts at `base` (another file's attachment may hold one), with their file positions made absolute
export async function readCZI(file, base) {
  const read = async (offset, length) => new DataView(await file.slice(offset, offset + length).arrayBuffer());
  const header = await read(base, 112);
  if (cziText(header, 0, 16) !== "ZISRAWFILE") throw new Error("not a Zeiss CZI file");
  const i64 = (view, at) => Number(view.getBigInt64(at, true));
  const [directoryAt, metadataAt, attachmentsAt] = [i64(header, 84), i64(header, 92), i64(header, 104)];
  const directoryHead = await read(base + directoryAt, 160);
  if (cziText(directoryHead, 0, 16) !== "ZISRAWDIRECTORY") throw new Error("CZI file has no subblock directory");
  const count = directoryHead.getInt32(32, true);
  const directory = await read(base + directoryAt + 160, i64(directoryHead, 24) - 128);
  const subblocks = [];
  for (let i = 0, at = 0; i < count; i++) {
    const dimensions = directory.getInt32(at + 28, true);
    const block = {
      pixelType: directory.getInt32(at + 2, true), position: base + i64(directory, at + 6), compression: directory.getInt32(at + 18, true),
      entryLength: 32 + 20 * dimensions, x: 0, y: 0, width: 0, height: 0, downsample: 1, scene: 0, m: 0, other: false,
    };
    for (let d = 0, dim = at + 32; d < dimensions; d++, dim += 20) {
      const [name, start, size, stored] = [cziText(directory, dim, 4), directory.getInt32(dim + 4, true), directory.getInt32(dim + 8, true), directory.getInt32(dim + 16, true)];
      if (name === "X") Object.assign(block, {x: start, width: stored, downsample: Math.round(size / stored)});
      else if (name === "Y") Object.assign(block, {y: start, height: stored});
      else if (name === "S") block.scene = start;
      else if (name === "M") block.m = start;
      else if (start !== 0) block.other = true;  // another channel, focal plane, time point...
    }
    if (!block.other && block.width && block.height) subblocks.push(block);
    at += 32 + 20 * dimensions;
  }
  return {base, subblocks, metadataAt: metadataAt && base + metadataAt, attachmentsAt: attachmentsAt && base + attachmentsAt};
}
export let cziZstd = null;
// a subblock's pixels as a bitmap
export async function decodeCZISubblock(file, block) {
  const head = new DataView(await file.slice(block.position, block.position + 48).arrayBuffer());
  const [metadataSize, dataSize] = [head.getInt32(32, true), Number(head.getBigInt64(40, true))];
  const dataAt = block.position + 32 + Math.max(256, 16 + block.entryLength) + metadataSize;
  let data = new Uint8Array(await file.slice(dataAt, dataAt + dataSize).arrayBuffer());
  const {width, height, pixelType, compression} = block;
  if (compression === 1) return createImageBitmap(new Blob([data], {type: "image/jpeg"}), {colorSpaceConversion: "none"});
  if (compression === 4) return createImageBitmap(await decodeJPEGXR(data));
  let hiLo = false;
  if (compression === 6) {  // zstd with a header of 1 or 3 bytes; the third may say 16-bit samples are split into low and high halves
    hiLo = data[0] === 3 && (data[2] & 1) === 1;
    data = data.subarray(data[0]);
  }
  if (compression === 5 || compression === 6) {
    cziZstd ??= GeoTIFF.getDecoder(50000, {});
    data = new Uint8Array((await cziZstd).decodeBlock(data.slice().buffer));
  } else if (compression !== 0) throw new Error(`CZI compression ${compression} is not supported`);
  if (hiLo) {
    const half = data.length >> 1, joined = new Uint8Array(data.length);
    for (let i = 0; i < half; i++) [joined[2 * i], joined[2 * i + 1]] = [data[i], data[half + i]];
    data = joined;
  }
  // samples to RGBA: BGR order, 16-bit samples to their high byte
  const [samples, bytes] = {0: [1, 1], 1: [1, 2], 3: [3, 1], 4: [3, 2], 9: [4, 1]}[pixelType] ?? [0, 0];
  if (!samples) throw new Error(`CZI pixel type ${pixelType} is not supported`);
  const rgba = new Uint8ClampedArray(width * height * 4), high = bytes - 1;
  for (let i = 0, at = 0; i < rgba.length; i += 4, at += samples * bytes) {
    if (samples === 1) rgba[i] = rgba[i + 1] = rgba[i + 2] = data[at + high];
    else [rgba[i], rgba[i + 1], rgba[i + 2]] = [data[at + 2 * bytes + high], data[at + bytes + high], data[at + high]];
    rgba[i + 3] = 255;
  }
  return createImageBitmap(new ImageData(rgba, width, height));
}
export async function openCZI(file) {
  const czi = await readCZI(file, 0);
  if (!czi.subblocks.length) throw new Error("CZI file has no image subblocks");
  // the metadata: the slide's size, scale and scan
  let xml = null;
  if (czi.metadataAt) {
    const head = new DataView(await file.slice(czi.metadataAt, czi.metadataAt + 40).arrayBuffer());
    if (cziText(head, 0, 16) === "ZISRAWMETADATA") xml = xmlDocument(await file.slice(czi.metadataAt + 288, czi.metadataAt + 288 + head.getInt32(32, true)).text());
  }
  const image = xml?.querySelector("Metadata > Information > Image");
  // tiles are placed from the top-left subblock, which may have negative coordinates; every scene shares the pyramid's common depth
  const [minX, minY] = [Math.min(...czi.subblocks.map(block => block.x)), Math.min(...czi.subblocks.map(block => block.y))];
  const width = Number(childText(image, ":scope > SizeX")) || Math.max(...czi.subblocks.filter(b => b.downsample === 1).map(b => b.x - minX + b.width));
  const height = Number(childText(image, ":scope > SizeY")) || Math.max(...czi.subblocks.filter(b => b.downsample === 1).map(b => b.y - minY + b.height));
  const deepest = new Map();
  for (const block of czi.subblocks) deepest.set(block.scene, Math.max(deepest.get(block.scene) ?? 1, block.downsample));
  const common = Math.min(...deepest.values());
  const byDownsample = Object.groupBy(czi.subblocks.filter(block => block.downsample <= common), block => block.downsample);
  const decoded = new Map();
  const tile = block => {
    let bitmap = decoded.get(block);
    decoded.delete(block);
    bitmap ??= decodeCZISubblock(file, block);
    bitmap.catch(() => decoded.delete(block));
    decoded.set(block, bitmap);
    if (decoded.size > CZI_TILE_CACHE) decoded.delete(decoded.keys().next().value);
    return bitmap;
  };
  const levels = Object.entries(byDownsample).map(([downsample, blocks]) => {
    downsample = Number(downsample);
    const [levelWidth, levelHeight] = [Math.floor(width / downsample), Math.floor(height / downsample)];
    // tiles in a grid of cells, each listing the tiles that reach into it, for finding those under a region
    const placed = blocks.map(block => ({block, left: (block.x - minX) / downsample, top: (block.y - minY) / downsample}))
      .sort((a, b) => a.block.m - b.block.m);  // the highest M is frontmost
    const cell = Math.max(...blocks.map(block => Math.max(block.width, block.height)));
    const cells = new Map();
    placed.forEach((tile, rank) => {
      tile.rank = rank;
      for (let cy = Math.floor(tile.top / cell); cy <= Math.floor((tile.top + tile.block.height) / cell); cy++)
        for (let cx = Math.floor(tile.left / cell); cx <= Math.floor((tile.left + tile.block.width) / cell); cx++)
          (cells.get(`${cx},${cy}`) ?? cells.set(`${cx},${cy}`, []).get(`${cx},${cy}`)).push(tile);
    });
    return {downsample, image: {
      getWidth: () => levelWidth, getHeight: () => levelHeight,
      async read(left, top, right, bottom) {
        const found = new Set();
        for (let cy = Math.floor(top / cell); cy <= Math.floor(bottom / cell); cy++)
          for (let cx = Math.floor(left / cell); cx <= Math.floor(right / cell); cx++)
            for (const tile of cells.get(`${cx},${cy}`) ?? [])
              if (tile.left < right && tile.left + tile.block.width > left && tile.top < bottom && tile.top + tile.block.height > top) found.add(tile);
        const tiles = [...found].sort((a, b) => a.rank - b.rank);
        const bitmaps = await Promise.all(tiles.map(({block}) => tile(block)));
        const canvas = new OffscreenCanvas(right - left, bottom - top), context = canvas.getContext("2d");
        context.fillStyle = "white";
        context.fillRect(0, 0, right - left, bottom - top);
        tiles.forEach(({left: x, top: y}, i) => context.drawImage(bitmaps[i], x - left, y - top));
        return canvas.transferToImageBitmap();
      },
    }};
  }).sort((a, b) => a.downsample - b.downsample);
  const {source, drawRegion} = pyramidSource(width, height, levels, readLevel);

  const metres = Number(xml?.querySelector("Metadata > Scaling > Items > Distance[Id='X'] > Value")?.textContent);
  const mpp = metres > 0 ? metres * 1e6 : null;
  const objectiveId = image?.querySelector(":scope > ObjectiveSettings > ObjectiveRef")?.getAttribute("Id");
  const objective = objectiveId && [...(xml.querySelectorAll("Metadata > Information > Instrument > Objectives > Objective") ?? [])].find(node => node.getAttribute("Id") === objectiveId);
  const application = xml?.querySelector("Metadata > Information > Application");
  const metadata = metadataRows({
    format: ["Zeiss CZI", CZI_COMPRESSIONS[czi.subblocks[0].compression]].filter(Boolean).join(", "), width, height, mpp, levels: levels.length, bytes: file.size,
    objective: Number(childText(objective, ":scope > NominalMagnification")) || null,
    scanner: xml?.querySelector("Metadata > Information > Instrument > Microscopes > Microscope")?.getAttribute("Name"),
    scanned: childText(xml, "Metadata > Information > Document > CreationDate") ?? childText(image, ":scope > AcquisitionDateAndTime"),
    original: childText(xml, "Metadata > Information > Document > Name"),
    software: [childText(application, ":scope > Name"), childText(application, ":scope > Version")].filter(Boolean).join(" "),
  });
  // the label, slide preview (macro) and thumbnail attachments
  const associated = [];
  if (czi.attachmentsAt) {
    const head = new DataView(await file.slice(czi.attachmentsAt, czi.attachmentsAt + 288).arrayBuffer());
    if (cziText(head, 0, 16) === "ZISRAWATTDIR") {
      const count = head.getInt32(32, true);
      const entries = new DataView(await file.slice(czi.attachmentsAt + 288, czi.attachmentsAt + 288 + 128 * count).arrayBuffer());
      for (let i = 0; i < count; i++) {
        const at = i * 128, name = {Label: "label", SlidePreview: "macro", Thumbnail: "thumbnail"}[cziText(entries, at + 48, 80)];
        if (!name || associated.some(([known]) => known === name)) continue;
        const segment = Number(entries.getBigInt64(at + 12, true)), type = cziText(entries, at + 40, 8);
        try {
          const segmentHead = new DataView(await file.slice(segment, segment + 48).arrayBuffer());
          const dataAt = segment + 288, size = segmentHead.getInt32(32, true);
          if (type === "JPG") associated.push([name, file.slice(dataAt, dataAt + size, "image/jpeg")]);
          else if (type === "CZI") {
            const embedded = await readCZI(file, dataAt);
            const bitmap = await decodeCZISubblock(file, embedded.subblocks[0]);
            const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
            canvas.getContext("2d").drawImage(bitmap, 0, 0);
            bitmap.close();
            associated.push([name, await canvas.convertToBlob({type: "image/png"})]);
          }
        } catch {}  // a photo that cannot be read is left out
      }
    }
  }
  return {width, height, mpp, metadata, associated, inferenceMpp: mpp, image: regionReader(drawRegion), drawRegion, source};
}
