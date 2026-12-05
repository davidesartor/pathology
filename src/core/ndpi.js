import {metadataRows} from "./metadata.js";
import {nextImageId, pyramidSource, regionReader} from "./pyramid.js";
import {openTIFF} from "./tiff.js";

// a Hamamatsu NDPI slide is a classic TIFF whose offsets reach past 4 GB: each directory's next offset is 8 bytes, and after it come the
// high 4 bytes of every entry's value or offset. Each level is one JPEG strip with restart markers, the scanner's MCU starts tag saying
// where each restart interval begins. A block of whole intervals is read as a JPEG of its own: the strip's header with the block's size,
// then the intervals' data rejoined with renumbered restart markers. The layout follows OpenSlide's hamamatsu reader
export const NDPI_BLOCK = 512;  // px a decoded block of restart intervals spans, at least
export const DECODED_BLOCKS = 64;  // ~1 MB each
export const decodedBlocks = new Map();
export const NDPI_TYPE_SIZES = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8};
export async function readNDPIDirectories(file) {
  const read = async (offset, length) => new DataView(await file.slice(offset, offset + length).arrayBuffer());
  const header = await read(0, 16);
  const little = header.getUint16(0) === 0x4949;
  if (header.getUint16(2, little) !== 42) return null;
  const u64 = (view, at) => view.getUint32(at, little) + view.getUint32(at + 4, little) * 2 ** 32;
  const directories = [];
  for (let offset = u64(header, 4), seen = new Set(); offset && !seen.has(offset) && directories.length < 256; ) {
    seen.add(offset);
    const count = (await read(offset, 2)).getUint16(0, little);
    const view = await read(offset + 2, count * 16 + 8);
    const tags = new Map();
    await Promise.all(Array.from({length: count}, async (_, i) => {
      const [tag, type, n] = [view.getUint16(i * 12, little), view.getUint16(i * 12 + 2, little), view.getUint32(i * 12 + 4, little)];
      const size = NDPI_TYPE_SIZES[type];
      if (!size) return;
      const high = view.getUint32(count * 12 + 8 + i * 4, little);
      const inline = size * n <= 4 && type !== 2;
      if (inline && high && (type === 4 || type === 9)) return tags.set(tag, [view.getUint32(i * 12 + 8, little) + high * 2 ** 32]);
      const values = inline ? new DataView(view.buffer, i * 12 + 8, 4) : await read(view.getUint32(i * 12 + 8, little) + high * 2 ** 32, size * n);
      if (type === 2) return tags.set(tag, new TextDecoder().decode(new Uint8Array(values.buffer, values.byteOffset, n)).replace(/\0[^]*$/, "").trim());
      const value = j => ({
        1: () => values.getUint8(j), 3: () => values.getUint16(j * 2, little), 4: () => values.getUint32(j * 4, little),
        5: () => values.getUint32(j * 8, little) / values.getUint32(j * 8 + 4, little), 6: () => values.getInt8(j), 7: () => values.getUint8(j),
        8: () => values.getInt16(j * 2, little), 9: () => values.getInt32(j * 4, little), 10: () => values.getInt32(j * 8, little) / values.getInt32(j * 8 + 4, little),
        11: () => values.getFloat32(j * 4, little), 12: () => values.getFloat64(j * 8, little), 16: () => Number(values.getBigUint64(j * 8, little)),
      })[type]();
      tags.set(tag, Array.from({length: n}, (_, j) => value(j)));
    }));
    directories.push(tags);
    offset = u64(view, count * 12);
  }
  return directories;
}

// a level's JPEG header and how its restart intervals tile it
export async function ndpiLevel(file, tags) {
  const [start, length] = [tags.get(273)[0], tags.get(279)[0]];
  // the scanner's MCU starts, relative to the strip
  const [low, high] = [tags.get(65426), tags.get(65432)];
  const starts = low?.map((value, i) => value + (high?.length === low.length ? high[i] * 2 ** 32 : 0));
  return jpegLevel(file, start, length, tags.get(256)[0], tags.get(257)[0], starts);
}
// a JPEG with restart markers (an NDPI level, a Hamamatsu VMS image) as a level read in blocks of whole intervals; its size is the JPEG's
// unless given. The intervals start where `starts` says if the restart markers they follow are there, else where a scan finds markers
export async function jpegLevel(file, start, length, givenWidth, givenHeight, givenStarts) {
  const bytes = new Uint8Array(await file.slice(start, start + Math.min(length, 1 << 20)).arrayBuffer());
  let [pos, sof, interval, headerLength, mcuWidth, mcuHeight, jpegWidth, jpegHeight] = [2, -1, 0, 0, 8, 8, 0, 0];
  while (pos + 4 <= bytes.length && !headerLength) {
    if (bytes[pos] !== 0xff) throw new Error("not a JPEG");
    const marker = bytes[pos + 1], segment = bytes[pos + 2] << 8 | bytes[pos + 3];
    if (marker === 0xff) { pos++; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      sof = marker === 0xc0 || marker === 0xc1 ? pos : -2;  // only baseline and extended JPEGs are cut into intervals here
      [jpegHeight, jpegWidth] = [bytes[pos + 5] << 8 | bytes[pos + 6], bytes[pos + 7] << 8 | bytes[pos + 8]];
      const components = bytes[pos + 9];
      if (components > 1) for (let c = 0; c < components; c++) {
        mcuWidth = Math.max(mcuWidth, 8 * (bytes[pos + 11 + c * 3] >> 4));
        mcuHeight = Math.max(mcuHeight, 8 * (bytes[pos + 11 + c * 3] & 15));
      }
    }
    if (marker === 0xdd) interval = bytes[pos + 4] << 8 | bytes[pos + 5];
    if (marker === 0xda) headerLength = pos + 2 + segment;
    pos += 2 + segment;
  }
  if (!headerLength) throw new Error("JPEG has no header");
  const [width, height] = [givenWidth ?? jpegWidth, givenHeight ?? jpegHeight];
  const level = {file, start, length, width, height, key: `ndpi${nextImageId()}`, getWidth: () => level.width, getHeight: () => level.height};
  level.read = (...window) => readNDPI(level, ...window);
  const across = Math.ceil(width / mcuWidth) / interval, down = Math.ceil(height / mcuHeight);
  if (!interval || sof < 0 || !Number.isInteger(across) || across * down < 2) {
    // one block, the whole strip. As in OpenSlide, the JPEG's size wins when the TIFF's disagrees, as it may at high downsamples
    if (jpegWidth && jpegHeight) [level.width, level.height] = [jpegWidth, jpegHeight];
    return Object.assign(level, {tileWidth: level.width, tileHeight: level.height, across: 1, down: 1, blockColumns: 1, blockRows: 1});
  }
  Object.assign(level, {header: bytes.slice(0, headerLength), sof, tileWidth: mcuWidth * interval, tileHeight: mcuHeight, across, down});
  level.blockColumns = Math.ceil(NDPI_BLOCK / level.tileWidth);
  level.blockRows = Math.ceil(NDPI_BLOCK / level.tileHeight);
  let starts = givenStarts?.length === across * down ? givenStarts : null;
  if (starts) {
    const checks = [...new Set([1, starts.length >> 1, starts.length - 1])];
    const markers = await Promise.all(checks.map(i => file.slice(start + starts[i] - 2, start + starts[i]).arrayBuffer().then(buffer => new Uint8Array(buffer))));
    if (markers.some(([ff, rst]) => ff !== 0xff || rst < 0xd0 || rst > 0xd7)) starts = null;
  }
  if (starts) starts[0] = headerLength;  // the first interval starts where the header ends
  level.starts = starts ?? await scanRestartMarkers(file, start, length, headerLength, across * down);
  return level;
}
export async function scanRestartMarkers(file, start, length, headerLength, count) {
  const starts = [headerLength];
  const CHUNK = 1 << 24;
  let previous = 0;
  for (let offset = headerLength; offset < length && starts.length < count; offset += CHUNK) {
    const bytes = new Uint8Array(await file.slice(start + offset, start + Math.min(length, offset + CHUNK)).arrayBuffer());
    if (previous === 0xff && bytes[0] >= 0xd0 && bytes[0] <= 0xd7) starts.push(offset + 1);
    for (let i = bytes.indexOf(0xff); i >= 0 && i + 1 < bytes.length; i = bytes.indexOf(0xff, i + 1))
      if (bytes[i + 1] >= 0xd0 && bytes[i + 1] <= 0xd7) starts.push(offset + i + 2);
    previous = bytes[bytes.length - 1];
  }
  if (starts.length < count) throw new Error("JPEG has fewer restart markers than its size needs");
  return starts.slice(0, count);
}

// block (bx, by) of a level, a JPEG of its own decoded once; the last ones decoded are kept, as neighbouring screen tiles share them
export function ndpiBlock(level, bx, by) {
  const key = `${level.key}/${bx}/${by}`;
  let block = decodedBlocks.get(key);
  decodedBlocks.delete(key);
  block ??= (() => {
    const {file, start, length, header, sof, starts, tileWidth, tileHeight, across, down, blockColumns, blockRows} = level;
    if (!header) return createImageBitmap(file.slice(start, start + length, "image/jpeg"), {colorSpaceConversion: "none"});
    const [c0, r0] = [bx * blockColumns, by * blockRows];
    const [c1, r1] = [Math.min(across, c0 + blockColumns), Math.min(down, r0 + blockRows)];
    const [width, height] = [Math.min(level.width, c1 * tileWidth) - c0 * tileWidth, Math.min(level.height, r1 * tileHeight) - r0 * tileHeight];
    const head = header.slice();
    head.set([height >> 8, height & 255, width >> 8, width & 255], sof + 5);
    const parts = [head];
    for (let r = r0, n = 0; r < r1; r++)
      for (let c = c0; c < c1; c++, n++) {
        const i = r * across + c;
        if (n) parts.push(new Uint8Array([0xff, 0xd0 + (n - 1) % 8]));
        parts.push(file.slice(start + starts[i], start + (i + 1 < starts.length ? starts[i + 1] - 2 : length)));
      }
    parts.push(new Uint8Array([0xff, 0xd9]));
    return createImageBitmap(new Blob(parts, {type: "image/jpeg"}), {colorSpaceConversion: "none"});
  })();
  block.catch(() => decodedBlocks.delete(key));
  decodedBlocks.set(key, block);
  if (decodedBlocks.size > DECODED_BLOCKS) decodedBlocks.delete(decodedBlocks.keys().next().value);
  return block;
}
// a level's pixels in [left, right) x [top, bottom), pieced together from the blocks they fall in
export async function readNDPI(level, left, top, right, bottom) {
  const [blockWidth, blockHeight] = [level.tileWidth * level.blockColumns, level.tileHeight * level.blockRows];
  const canvas = new OffscreenCanvas(right - left, bottom - top), context = canvas.getContext("2d");
  const reads = [];
  for (let by = Math.floor(top / blockHeight); by * blockHeight < bottom; by++)
    for (let bx = Math.floor(left / blockWidth); bx * blockWidth < right; bx++)
      reads.push(ndpiBlock(level, bx, by).then(bitmap => context.drawImage(bitmap, bx * blockWidth - left, by * blockHeight - top)));
  await Promise.all(reads);
  return canvas.transferToImageBitmap();
}

export async function openNDPI(file) {
  const directories = await readNDPIDirectories(file);
  if (!directories?.[0]?.has(65420)) return openTIFF(file);  // named .ndpi, but a plain TIFF
  // pyramid levels have a source lens (objective) above 0; other focal planes and the slide's macro (-1) and map (-2) photos are left out
  const lens = tags => tags.get(65421)?.[0] ?? 0;
  const pyramid = directories.filter(tags => lens(tags) > 0 && (tags.get(65424)?.[0] ?? 0) === 0);
  if (!pyramid.length) throw new Error("NDPI file has no pyramid levels");
  const stored = (await Promise.all(pyramid.map(tags => ndpiLevel(file, tags)))).sort((a, b) => b.width - a.width);
  const [width, height] = [stored[0].width, stored[0].height];
  const levels = stored
    .filter(image => Math.abs(image.height - height * image.width / width) < 2)
    .map(image => ({image, downsample: width / image.width}));
  const {source, drawRegion} = pyramidSource(width, height, levels, readNDPI);

  const tags = pyramid.find(tags => tags.get(256)[0] === width) ?? pyramid[0];
  const pxPerUnit = tags.get(282)?.[0] ?? 0, unit = tags.get(296)?.[0] ?? 2;
  const hasMpp = pxPerUnit > 1 && unit > 1;
  const mpp = hasMpp ? (unit === 3 ? 1e4 : 25400) / pxPerUnit : null;
  const text = tag => typeof tags.get(tag) === "string" && tags.get(tag) || null;
  const metadata = metadataRows({
    format: "Hamamatsu NDPI, JPEG", width, height, mpp, levels: levels.length, bytes: file.size,
    objective: lens(tags), scanner: [text(271), text(272)].filter(Boolean).join(" "), scanned: text(306), software: text(305),
  });
  const macro = directories.find(tags => lens(tags) === -1 && tags.has(273));
  const associated = macro ? [["macro", file.slice(macro.get(273)[0], macro.get(273)[0] + macro.get(279)[0], "image/jpeg")]] : [];
  // OpenSlide reads an NDPI's resolution as a double
  return {width, height, mpp, metadata, associated, inferenceMpp: mpp, image: regionReader(drawRegion), drawRegion, source};
}
