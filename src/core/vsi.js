import {decodeJPEG2000} from "./codecs.js";
import {cziText} from "./czi.js";
import {metadataRows} from "./metadata.js";
import {imageBlob, pyramidSource, readLevel, regionReader} from "./pyramid.js";

// Olympus/Evident VSI (cellSens, VS120, VS200): the .vsi file is a TIFF holding small photos and a tree of tags describing each
// pyramid (its name, size, tile origin, px size and objective); the pyramids' tiles are in _name_/stackN/frame_t.ets files, each a
// table of chunks, one tile of one level each, in JPEG, JPEG 2000, PNG, BMP or raw. The layout follows Bio-Formats' cellSens reader
export const VSI_COMPRESSIONS = {0: "uncompressed", 2: "JPEG", 3: "JPEG 2000", 8: "PNG", 9: "BMP"};
export const VSI_TILE_CACHE = 64;
export const isVSI = name => /\.vsi$/i.test(name);
// the pyramids the tag tree describes, in order of their metadata blocks
export function vsiPyramids(view) {
  const pyramids = [];
  let index = -1, previous = 0;
  const utf16 = (at, length) => new TextDecoder("utf-16le").decode(new Uint8Array(view.buffer, view.byteOffset + at, length)).replace(/\0.*$/s, "");
  // a tag container: a 24-byte header, then fields linked by offsets; a field may hold a container of its own. Returns where reading stopped
  function readTags(start, depth) {
    if (depth > 64 || start + 24 >= view.byteLength) return view.byteLength;
    const fieldsAt = start + Number(view.getBigInt64(start + 8, true)), count = view.getInt32(start + 16, true) & 0xfffffff;
    for (let i = 0, at = fieldsAt; i < count; i++) {
      if (at < 0 || at + 16 >= view.byteLength) break;
      const fieldType = view.getInt32(at, true), tag = view.getInt32(at + 4, true), next = view.getUint32(at + 8, true), size = view.getInt32(at + 12, true);
      const [extraTag, extended, inline] = [(fieldType >>> 27) & 1, (fieldType >>> 28) & 1, (fieldType >>> 30) & 1];
      const type = fieldType & 0xffffff;
      let data = at + 16 + (extraTag ? 4 : 0);
      if (tag < 0) return inline ? data : data + size;
      if (tag === 2018 && previous === 2002) index++;  // external file properties after an image frame volume: the next pyramid
      else if (tag === 2109 || tag === 2062) index = -1;  // document or slide properties
      previous = tag;
      while (index >= pyramids.length) pyramids.push({});
      const pyramid = pyramids[index];
      if (extended && type === 0) {  // a new volume: containers one after another
        for (const end = data + size; data < end && data < view.byteLength;) {
          const stop = readTags(data, depth + 1);
          if (stop <= data) break;
          data = stop;
        }
      } else if (extended && (type === 1 || type === 2)) readTags(data, depth + 1);
      else if (!inline && size > 0 && pyramid && data + size <= view.byteLength) {
        if (tag === 2053 && size >= 16 && pyramid.width === undefined) [pyramid.width, pyramid.height] = [view.getInt32(data + 8, true), view.getInt32(data + 12, true)];
        else if (tag === 2410 && size >= 8) [pyramid.originX, pyramid.originY] = [view.getInt32(data, true), view.getInt32(data + 4, true)];
        else if (tag === 2019 && size >= 8 && pyramid.mpp === undefined) pyramid.mpp = view.getFloat64(data, true);
        else if (tag === 120060 && size >= 8) pyramid.objective = view.getFloat64(data, true);
        else if (tag === 2030 && type === 8192 && pyramid.name === undefined) pyramid.name = utf16(data, size);
      }
      if (next === 0 || tag === -494804095) return start + size + 32;
      at = start + next;
    }
    return view.byteLength;
  }
  readTags(8, 0);
  return pyramids;
}
// an ETS file's tile format and the chunk table of its first plane, by level
export async function readETS(file) {
  const read = async (offset, length) => new DataView(await file.slice(offset, offset + length).arrayBuffer());
  const head = await read(0, 64);
  if (cziText(head, 0, 4) !== "SIS") throw new Error(`${file.name} is not an ETS file`);
  const dimensions = head.getInt32(12, true), extraAt = Number(head.getBigInt64(16, true));
  const chunksAt = Number(head.getBigInt64(32, true)), chunkCount = head.getInt32(40, true);
  const extra = await read(extraAt, 156);
  if (cziText(extra, 0, 4) !== "ETS") throw new Error(`${file.name} is not an ETS file`);
  const [pixelType, channels, , compression, , tileWidth, tileHeight] = Array.from({length: 7}, (_, i) => extra.getInt32(8 + 4 * i, true));
  const background = [0, 1, 2].map(i => extra.getUint8(108 + Math.min(i, channels - 1)));
  const [bgr, pyramid] = [extra.getInt32(148, true) === 1, extra.getInt32(152, true) !== 0];
  if (pixelType !== 2) throw new Error("only 8-bit VSI slides are supported");  // unsigned bytes
  const step = 4 + 4 * dimensions + 16, table = await read(chunksAt, step * chunkCount);
  const levels = [];
  for (let i = 0, at = 0; i < chunkCount; i++, at += step) {
    const coordinates = Array.from({length: dimensions}, (_, d) => table.getInt32(at + 4 + 4 * d, true));
    const level = pyramid ? coordinates.at(-1) : 0;
    if (coordinates.slice(2, pyramid ? -1 : undefined).some(Boolean)) continue;  // another focal plane, channel or time point
    const offset = Number(table.getBigInt64(at + 4 + 4 * dimensions, true)), length = table.getInt32(at + 12 + 4 * dimensions, true);
    const tiles = levels[level] ??= {columns: 0, rows: 0, tiles: new Map()};
    tiles.columns = Math.max(tiles.columns, coordinates[0] + 1);
    tiles.rows = Math.max(tiles.rows, coordinates[1] + 1);
    tiles.tiles.set(`${coordinates[0]},${coordinates[1]}`, [offset, length]);
  }
  return {file, channels, compression, tileWidth, tileHeight, background, bgr, levels};
}
export async function decodeVSITile(ets, [offset, length]) {
  const bytes = new Uint8Array(await ets.file.slice(offset, offset + length).arrayBuffer());
  const {compression, tileWidth, tileHeight, channels, bgr} = ets;
  if (compression === 2) return createImageBitmap(new Blob([bytes], {type: "image/jpeg"}), {colorSpaceConversion: "none"});
  if (compression === 8 || compression === 9) return createImageBitmap(new Blob([bytes], {type: compression === 8 ? "image/png" : "image/bmp"}));
  let pixels = bytes, [width, height, samples] = [tileWidth, tileHeight, channels];
  if (compression === 3) {
    ({pixels, width, height, samples} = await decodeJPEG2000(bytes));
  } else if (compression !== 0) throw new Error(`VSI compression ${compression} is not supported`);
  const rgba = new Uint8ClampedArray(width * height * 4);
  const [r, b] = bgr ? [2, 0] : [0, 2];
  for (let i = 0, at = 0; i < rgba.length; i += 4, at += samples) {
    if (samples < 3) rgba[i] = rgba[i + 1] = rgba[i + 2] = pixels[at];
    else [rgba[i], rgba[i + 1], rgba[i + 2]] = [pixels[at + r], pixels[at + 1], pixels[at + b]];
    rgba[i + 3] = 255;
  }
  return createImageBitmap(new ImageData(rgba, width, height));
}
// a pyramid's levels: level n is 2^n times smaller, its tiles placed on a grid shifted by the tile origin, on the background colour
export function vsiLevels(ets, pyramid) {
  const decoded = new Map(), [width, height] = [pyramid.width, pyramid.height];
  const tile = chunk => {
    let bitmap = decoded.get(chunk);
    decoded.delete(chunk);
    bitmap ??= decodeVSITile(ets, chunk);
    bitmap.catch(() => decoded.delete(chunk));
    decoded.set(chunk, bitmap);
    if (decoded.size > VSI_TILE_CACHE) decoded.delete(decoded.keys().next().value);
    return bitmap;
  };
  return ets.levels.map((grid, level) => {
    const downsample = 2 ** level, [tw, th] = [ets.tileWidth, ets.tileHeight];
    const [dx, dy] = [Math.trunc((pyramid.originX ?? 0) / downsample), Math.trunc((pyramid.originY ?? 0) / downsample)];
    const [levelWidth, levelHeight] = [Math.max(1, Math.floor(width / downsample)), Math.max(1, Math.floor(height / downsample))];
    return grid && {downsample, image: {
      getWidth: () => levelWidth, getHeight: () => levelHeight,
      async read(left, top, right, bottom) {
        const canvas = new OffscreenCanvas(right - left, bottom - top), context = canvas.getContext("2d");
        context.fillStyle = `rgb(${ets.background.join(",")})`;
        context.fillRect(0, 0, right - left, bottom - top);
        const places = [];
        for (let row = Math.max(0, Math.floor((top - dy) / th)); row <= Math.min(grid.rows - 1, Math.floor((bottom - 1 - dy) / th)); row++)
          for (let column = Math.max(0, Math.floor((left - dx) / tw)); column <= Math.min(grid.columns - 1, Math.floor((right - 1 - dx) / tw)); column++) {
            const chunk = grid.tiles.get(`${column},${row}`);
            if (chunk) places.push([tile(chunk), column * tw + dx - left, row * th + dy - top]);
          }
        for (const [bitmap, x, y] of places) context.drawImage(await bitmap, x, y);
        return canvas.transferToImageBitmap();
      },
    }};
  }).filter(Boolean);
}
export async function openVSI(vsi, stacks) {
  if (!stacks.length) throw new Error(`a VSI slide is a folder: use Open folder on the folder holding ${vsi.name} and its _${slideName(vsi)}_ folder`);
  const pyramids = vsiPyramids(new DataView(await vsi.arrayBuffer())).filter(pyramid => pyramid.width > 0 && pyramid.height > 0);
  // each ETS file belongs to the pyramid whose size its level 0 tiles cover, as Bio-Formats matches them, else to the next one in order
  const found = [], taken = new Set();
  for (const [index, [, file]] of stacks.entries()) {
    const ets = await readETS(file);
    if (!ets.levels[0]) continue;
    const [coveredWidth, coveredHeight] = [ets.levels[0].columns * ets.tileWidth, ets.levels[0].rows * ets.tileHeight];
    const fits = pyramid => !taken.has(pyramid) && pyramid.width <= coveredWidth && pyramid.width >= coveredWidth - ets.tileWidth
      && pyramid.height <= coveredHeight && pyramid.height >= coveredHeight - ets.tileHeight;
    const pyramid = pyramids.find(fits) ?? (pyramids[index] && !taken.has(pyramids[index]) ? pyramids[index] : null);
    if (!pyramid) continue;
    taken.add(pyramid);
    found.push({ets, pyramid});
  }
  // the slide is the largest pyramid that is not the overview photo of the whole glass
  const isOverview = ({pyramid}) => /^overview$/i.test(pyramid.name ?? "");
  const main = found.filter(item => !isOverview(item)).sort((a, b) => b.pyramid.width * b.pyramid.height - a.pyramid.width * a.pyramid.height)[0];
  if (!main) throw new Error(`no slide image found in ${vsi.name}'s ETS files`);
  const {ets, pyramid: {width, height, mpp: pyramidMpp, objective}} = main;
  const levels = vsiLevels(ets, main.pyramid);
  const {source, drawRegion} = pyramidSource(width, height, levels, readLevel);
  const mpp = pyramidMpp > 0 ? pyramidMpp : null;
  const metadata = metadataRows({
    format: ["Olympus VSI", VSI_COMPRESSIONS[ets.compression]].filter(Boolean).join(", "), width, height, mpp, levels: levels.length,
    bytes: vsi.size + stacks.reduce((sum, [, file]) => sum + file.size, 0), objective: objective || null,
  });
  // the overview pyramid, at its first level no larger than a photo, as the macro; the .vsi file's first TIFF photo as the thumbnail
  const associated = [];
  const overview = found.find(isOverview);
  if (overview) try {
    const overviewLevels = vsiLevels(overview.ets, overview.pyramid);
    const {image} = overviewLevels.find(({image}) => Math.max(image.getWidth(), image.getHeight()) <= 2048) ?? overviewLevels.at(-1);
    const bitmap = await image.read(0, 0, image.getWidth(), image.getHeight());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    bitmap.close();
    associated.push(["macro", await canvas.convertToBlob({type: "image/png"})]);
  } catch {}  // a photo that cannot be read is left out
  try {
    const tiff = await GeoTIFF.fromBlob(vsi);
    associated.push(["thumbnail", await imageBlob(await tiff.getImage(0))]);
  } catch {}
  return {width, height, mpp, metadata, associated, inferenceMpp: mpp, image: regionReader(drawRegion), drawRegion, source};
}
