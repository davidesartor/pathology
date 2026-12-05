import {JPEG2000Decoder} from "./codecs.js";
import {metadataRows} from "./metadata.js";
import {fromYCbCr, nextImageId, pyramidSource, readLevel, regionReader} from "./pyramid.js";

// a DICOM whole-slide image is a folder of .dcm files of one series: each pyramid level (or part of one, a concatenation) is a file whose
// frames are tiles of the level, in row order (TILED_FULL) or each placed by its own position (TILED_SPARSE), and the label, overview
// and thumbnail photos are files of their own. Only explicit VR little endian files are read. The layout follows OpenSlide's dicom reader
export const DICOM_LONG_VRS = new Set(["OB", "OD", "OF", "OL", "OV", "OW", "SQ", "SV", "UC", "UN", "UR", "UT", "UV"]);
export const DICOM_NUMBER_SIZES = {US: 2, SS: 2, UL: 4, SL: 4, FL: 4, FD: 8, UV: 8, SV: 8};
export const DECODED_FRAMES = 96;  // ~0.3 MB each for 256 px tiles
export const decodedFrames = new Map();
export const dicomTag = (view, at) => (view.getUint16(at, true) << 16 | view.getUint16(at + 2, true)) >>> 0;
// a dataset's elements by tag, sequences as arrays of datasets; reading stops at the pixel data, whose place is kept.
// A read past the buffer throws a RangeError, and the caller reads more of the file
export function dicomElements(view, at, end) {
  const elements = new Map();
  while (at < end) {
    const tag = dicomTag(view, at);
    if (tag === 0xfffee00d) return {elements, at: at + 8};  // end of an item of undefined length
    const vr = String.fromCharCode(view.getUint8(at + 4), view.getUint8(at + 5));
    const long = DICOM_LONG_VRS.has(vr);
    const length = long ? view.getUint32(at + 8, true) : view.getUint16(at + 6, true);
    at += long ? 12 : 8;
    if (tag === 0x7fe00010) {
      elements.set(tag, {at, length});
      return {elements, at};
    }
    if (vr === "SQ") {
      const items = [], stop = length === 0xffffffff ? Infinity : at + length;
      while (at < stop) {
        const [itemTag, itemLength] = [dicomTag(view, at), view.getUint32(at + 4, true)];
        at += 8;
        if (itemTag === 0xfffee0dd) break;  // end of a sequence of undefined length
        const item = dicomElements(view, at, itemLength === 0xffffffff ? Infinity : at + itemLength);
        items.push(item.elements);
        at = itemLength === 0xffffffff ? item.at : at + itemLength;
      }
      elements.set(tag, items);
    } else {
      if (length === 0xffffffff) throw new Error("DICOM element of undefined length outside the pixel data");
      elements.set(tag, {vr, bytes: new Uint8Array(view.buffer, view.byteOffset + at, length)});
      at += length;
    }
  }
  return {elements, at};
}
export const dicomText = (elements, tag) => {
  const bytes = elements?.get(tag)?.bytes;
  return bytes ? new TextDecoder().decode(bytes).replace(/[\0 ]+$/, "").trim() || null : null;
};
export function dicomNumbers(elements, tag) {
  const element = elements?.get(tag);
  if (!element?.bytes) return [];
  const size = DICOM_NUMBER_SIZES[element.vr];
  if (!size) return (dicomText(elements, tag) ?? "").split("\\").filter(Boolean).map(Number);
  const view = new DataView(element.bytes.buffer, element.bytes.byteOffset, element.bytes.byteLength);
  const read = {US: "getUint16", SS: "getInt16", UL: "getUint32", SL: "getInt32", FL: "getFloat32", FD: "getFloat64", UV: "getBigUint64", SV: "getBigInt64"}[element.vr];
  return Array.from({length: element.bytes.length / size}, (_, i) => Number(view[read](i * size, true)));
}
export const dicomNumber = (elements, tag) => dicomNumbers(elements, tag)[0] ?? null;
export const dicomItem = (elements, ...tags) => tags.reduce((item, tag) => item?.get(tag)?.[0], elements);

// a file's elements up to its pixel data, or null if it is not a DICOM file; more of the file is read until they fit
export async function readDICOMHeader(file) {
  for (let size = 1 << 20; ; size *= 4) {
    const buffer = await file.slice(0, size).arrayBuffer(), view = new DataView(buffer);
    if (buffer.byteLength < 144 || new TextDecoder().decode(new Uint8Array(buffer, 128, 4)) !== "DICM") return null;
    try {
      const metaEnd = 144 + view.getUint32(140, true);  // the file meta group's length, its first element
      const meta = dicomElements(view, 132, metaEnd).elements;
      const syntax = dicomText(meta, 0x00020010);
      if (syntax === "1.2.840.10008.1.2" || syntax === "1.2.840.10008.1.2.2") throw new Error(`DICOM files in implicit VR or big endian (${syntax}) are not supported`);
      const {elements} = dicomElements(view, metaEnd, buffer.byteLength >= file.size ? buffer.byteLength : Infinity);
      return {file, syntax, elements};
    } catch (error) {
      if (!(error instanceof RangeError) || buffer.byteLength >= file.size) throw error;
    }
  }
}

// each frame's byte range in the file: uncompressed frames follow each other; compressed ones are items of the pixel data, found from
// the extended or basic offset table, or else by walking the items, one per frame
export async function dicomFrameRanges(header, count) {
  const {file, elements} = header, pixels = elements.get(0x7fe00010);
  if (!pixels) throw new Error("DICOM image has no pixel data");
  if (pixels.length !== 0xffffffff) {
    const size = pixels.length / count;
    return Array.from({length: count}, (_, i) => [pixels.at + i * size, pixels.at + (i + 1) * size]);
  }
  const head = new DataView(await file.slice(pixels.at, pixels.at + 8).arrayBuffer());
  const tableLength = head.getUint32(4, true), first = pixels.at + 8 + tableLength;
  let offsets = dicomNumbers(elements, 0x7fe00001);
  if (!offsets.length && tableLength) {
    const table = new DataView(await file.slice(pixels.at + 8, first).arrayBuffer());
    offsets = Array.from({length: tableLength / 4}, (_, i) => table.getUint32(i * 4, true));
  }
  if (offsets.length === count) return offsets.map((offset, i) => [first + offset, i + 1 < count ? first + offsets[i + 1] : file.size]);
  const items = [];
  let chunk = new DataView(new ArrayBuffer(0)), chunkAt = first;
  for (let at = first; at + 8 <= file.size;) {
    if (at + 8 > chunkAt + chunk.byteLength) [chunk, chunkAt] = [new DataView(await file.slice(at, at + (4 << 20)).arrayBuffer()), at];
    const tag = dicomTag(chunk, at - chunkAt);
    if (tag !== 0xfffee000) break;
    const end = at + 8 + chunk.getUint32(at - chunkAt + 4, true);
    items.push([at, end]);
    at = end;
  }
  if (items.length === count) return items;
  if (count === 1 && items.length) return [[items[0][0], items.at(-1)[1]]];
  throw new Error("DICOM frames split into several items, with no offset table");
}
// a compressed frame's data: its items' contents, joined
export function dicomFrameData(buffer) {
  const view = new DataView(buffer), parts = [];
  for (let at = 0; at + 8 <= buffer.byteLength && dicomTag(view, at) === 0xfffee000;) {
    const length = view.getUint32(at + 4, true);
    parts.push(new Uint8Array(buffer, at + 8, Math.min(length, buffer.byteLength - at - 8)));
    at += 8 + length;
  }
  if (parts.length === 1) return parts[0];
  const data = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  parts.reduce((at, part) => (data.set(part, at), at + part.length), 0);
  return data;
}
export const DICOM_SYNTAXES = {
  "1.2.840.10008.1.2.1": "uncompressed", "1.2.840.10008.1.2.4.50": "JPEG", "1.2.840.10008.1.2.4.51": "JPEG",
  "1.2.840.10008.1.2.4.90": "JPEG 2000", "1.2.840.10008.1.2.4.91": "JPEG 2000",
  "1.2.840.10008.1.2.4.201": "HTJ2K", "1.2.840.10008.1.2.4.202": "HTJ2K", "1.2.840.10008.1.2.4.203": "HTJ2K",
};
// a frame as a bitmap. JPEGs whose samples are RGB, not YCbCr, get an Adobe marker saying so, or the browser converts them as YCbCr
export async function decodeDICOMFrame(instance, range) {
  const {syntax, columns, rows, samples, photometric, planar} = instance;
  const buffer = await instance.file.slice(...range).arrayBuffer();
  const kind = DICOM_SYNTAXES[syntax];
  if (kind === "JPEG") {
    let data = dicomFrameData(buffer);
    if (photometric === "RGB") data = new Blob([data.subarray(0, 2), new Uint8Array([0xff, 0xee, 0, 14, 65, 100, 111, 98, 101, 0, 100, 0, 0, 0, 0, 0]), data.subarray(2)]);
    return createImageBitmap(new Blob([data], {type: "image/jpeg"}), {colorSpaceConversion: "none"});
  }
  let pixels;
  if (kind === "JPEG 2000" || kind === "HTJ2K") pixels = new Uint8Array(await new JPEG2000Decoder().decodeBlock(dicomFrameData(buffer).slice().buffer));
  else if (kind === "uncompressed") pixels = new Uint8Array(buffer);
  else throw new Error(`DICOM transfer syntax ${syntax} is not supported`);
  const rgba = new Uint8ClampedArray(columns * rows * 4), count = columns * rows;
  for (let i = 0; i < count; i++) {
    const at = planar ? i : i * samples, step = planar ? count : 1;
    rgba[i * 4] = pixels[at];
    rgba[i * 4 + 1] = pixels[at + (samples > 1 ? step : 0)];
    rgba[i * 4 + 2] = pixels[at + (samples > 1 ? 2 * step : 0)];
    rgba[i * 4 + 3] = 255;
  }
  if (kind === "uncompressed" && photometric === "YBR_FULL") fromYCbCr(rgba);
  return createImageBitmap(new ImageData(rgba, columns, rows));
}

// one image of the series (a level, or a photo) from the files holding its frames; tiles left out of a sparse image are white
export async function dicomImage(headers) {
  const tiles = new Map();
  let first = null;
  for (const header of headers) {
    const {elements} = header;
    const instance = {
      file: header.file, syntax: header.syntax, photometric: dicomText(elements, 0x00280004),
      columns: dicomNumber(elements, 0x00280011), rows: dicomNumber(elements, 0x00280010),
      samples: dicomNumber(elements, 0x00280002) ?? 1, planar: dicomNumber(elements, 0x00280006) === 1,
    };
    if (dicomNumber(elements, 0x00280100) !== 8) throw new Error("only 8-bit DICOM images are supported");
    first ??= {...instance, width: dicomNumber(elements, 0x00480006) ?? instance.columns, height: dicomNumber(elements, 0x00480007) ?? instance.rows};
    const count = dicomNumber(elements, 0x00280008) ?? 1;
    const ranges = await dicomFrameRanges(header, count);
    const [across, down] = [Math.ceil(first.width / first.columns), Math.ceil(first.height / first.rows)];
    const perFrame = elements.get(0x52009230);
    if (dicomText(elements, 0x00209311) === "TILED_SPARSE" && perFrame) {
      // other focal planes are left out: only frames at the first frame's depth
      const depth = frame => dicomNumber(dicomItem(frame, 0x0048021a), 0x0040074a);
      const plane = depth(perFrame[0]);
      perFrame.forEach((frame, i) => {
        const position = dicomItem(frame, 0x0048021a);
        if (!position || depth(frame) !== plane) return;
        const [x, y] = [dicomNumber(position, 0x0048021e) - 1, dicomNumber(position, 0x0048021f) - 1];
        const key = `${Math.floor(x / first.columns)},${Math.floor(y / first.rows)}`;
        if (!tiles.has(key)) tiles.set(key, {instance, range: ranges[i]});
      });
    } else {
      // frames run across, then down, then through focal planes and optical paths, of which only the first are read
      const offset = dicomNumber(elements, 0x00209228) ?? 0;
      ranges.forEach((range, i) => {
        if (offset + i < across * down) tiles.set(`${(offset + i) % across},${Math.floor((offset + i) / across)}`, {instance, range});
      });
    }
  }
  const {width, height, columns, rows} = first, key = nextImageId();
  const frame = (tx, ty) => {
    const id = `${key}/${tx}/${ty}`;
    let bitmap = decodedFrames.get(id);
    decodedFrames.delete(id);
    const tile = tiles.get(`${tx},${ty}`);
    if (!tile) return null;
    bitmap ??= decodeDICOMFrame(tile.instance, tile.range);
    bitmap.catch(() => decodedFrames.delete(id));
    decodedFrames.set(id, bitmap);
    if (decodedFrames.size > DECODED_FRAMES) decodedFrames.delete(decodedFrames.keys().next().value);
    return bitmap;
  };
  return {
    getWidth: () => width, getHeight: () => height, syntax: first.syntax,
    async read(left, top, right, bottom) {
      const canvas = new OffscreenCanvas(right - left, bottom - top), context = canvas.getContext("2d");
      context.fillStyle = "white";
      context.fillRect(0, 0, right - left, bottom - top);
      const reads = [];
      for (let ty = Math.floor(top / rows); ty * rows < bottom; ty++)
        for (let tx = Math.floor(left / columns); tx * columns < right; tx++)
          reads.push(frame(tx, ty)?.then(bitmap => context.drawImage(bitmap, tx * columns - left, ty * rows - top)));
      await Promise.all(reads);
      return canvas.transferToImageBitmap();
    },
  };
}

export async function openDICOM(files) {
  const headers = (await Promise.all(files.map(readDICOMHeader))).filter(header => header?.elements.has(0x7fe00010));
  const kind = header => (dicomText(header.elements, 0x00080008) ?? "").split("\\")[2];
  const size = header => (dicomNumber(header.elements, 0x00480006) ?? 0) * (dicomNumber(header.elements, 0x00480007) ?? 0);
  // the series of the largest pyramid level; other series in the folder are left out
  const largest = headers.filter(header => kind(header) === "VOLUME").sort((a, b) => size(b) - size(a))[0];
  if (!largest) throw new Error("no DICOM whole-slide image in its files");
  const series = dicomText(largest.elements, 0x0020000e);
  const ofSeries = headers.filter(header => dicomText(header.elements, 0x0020000e) === series);
  // a level is the files of one size; parts of a concatenation are joined, and of other files of that size (another focal plane or
  // optical path) only the first is read
  const bySize = Object.values(Object.groupBy(ofSeries.filter(header => kind(header) === "VOLUME"), size));
  const stored = await Promise.all(bySize.map(group => {
    const concatenation = dicomText(group[0].elements, 0x00209161);
    return dicomImage(concatenation ? group.filter(header => dicomText(header.elements, 0x00209161) === concatenation) : group.slice(0, 1));
  }));
  stored.sort((a, b) => b.getWidth() - a.getWidth());
  const [width, height] = [stored[0].getWidth(), stored[0].getHeight()];
  const levels = stored.map(image => ({image, downsample: width / image.getWidth()}));
  const {source, drawRegion} = pyramidSource(width, height, levels, readLevel);

  const {elements} = bySize.flat().find(header => size(header) === width * height);
  const spacing = dicomNumbers(dicomItem(elements, 0x52009229, 0x00289110), 0x00280030);  // mm, rows then columns
  const mpp = spacing[1] > 0 ? spacing[1] * 1e3 : null;
  const date = (dicomText(elements, 0x0008002a) ?? `${dicomText(elements, 0x00080023) ?? ""}${dicomText(elements, 0x00080033) ?? ""}`)
    .match(/^(\d{4})(\d\d)(\d\d)(?:(\d\d)(\d\d)(\d\d))?/);
  const metadata = metadataRows({
    format: ["DICOM WSI", DICOM_SYNTAXES[stored[0].syntax]].filter(Boolean).join(", "),
    width, height, mpp, levels: levels.length, bytes: ofSeries.reduce((sum, header) => sum + header.file.size, 0),
    objective: dicomNumber(dicomItem(elements, 0x00480105), 0x00480112),
    scanner: [dicomText(elements, 0x00080070), dicomText(elements, 0x00081090)].filter(Boolean).join(" "),
    scanned: date && `${date[1]}-${date[2]}-${date[3]}${date[4] ? ` ${date[4]}:${date[5]}:${date[6]}` : ""}`,
    original: dicomText(elements, 0x00400512),
    software: dicomText(elements, 0x00181020),
  });
  // the label, overview and thumbnail photos, named as OpenSlide names them
  const associated = [];
  for (const [name, type] of [["label", "LABEL"], ["macro", "OVERVIEW"], ["thumbnail", "THUMBNAIL"]]) {
    const header = ofSeries.find(header => kind(header) === type);
    if (!header) continue;
    try {
      const image = await dicomImage([header]);
      const canvas = new OffscreenCanvas(image.getWidth(), image.getHeight());
      const bitmap = await image.read(0, 0, image.getWidth(), image.getHeight());
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      bitmap.close();
      associated.push([name, await canvas.convertToBlob({type: "image/png"})]);
    } catch {}  // a photo that cannot be read is left out
  }
  return {width, height, mpp, metadata, associated, inferenceMpp: mpp, image: regionReader(drawRegion), drawRegion, source};
}
