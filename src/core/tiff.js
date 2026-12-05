import {metadataRows, TIFF_COMPRESSIONS} from "./metadata.js";

// a TIFF on this computer, read in place: each screen tile is decoded from the finest stored level no finer than it needs.
// Reduced levels come from OME-TIFF SubIFDs or from further images of the same shape; without them, zoomed-out views are slow
// geotiff.js's LZW decoder has a 4093-entry table, but TIFF LZW codes reach 4094 and it then loops forever.
// Each code's string is a run already written to the output, so it is copied from there rather than walked back through a prefix chain
function decodeLZW(buffer) {
  const input = new Uint8Array(buffer);
  const start = new Int32Array(4096), length = new Uint16Array(4096).fill(1, 0, 256);
  let out = new Uint8Array(input.length * 4), size = 0;
  let bit = 0, width = 9, next = 258, previous = -1;
  while (bit + width <= input.length * 8) {
    const byte = bit >> 3;
    const code = ((input[byte] << 16 | input[byte + 1] << 8 | input[byte + 2]) >>> (24 - width - (bit & 7))) & ((1 << width) - 1);
    bit += width;
    if (code === 257) break;
    if (code === 256) { width = 9; next = 258; previous = -1; continue; }
    const known = code < next;
    if (!known && previous < 0) break;
    const entryLength = known ? length[code] : length[previous] + 1;  // unknown code = previous string + its own first byte
    if (size + entryLength > out.length) { const grown = new Uint8Array(out.length * 2); grown.set(out); out = grown; }
    if (code < 256) out[size] = code;
    else {
      const [from, copied] = known ? [start[code], entryLength] : [size - length[previous], entryLength - 1];
      for (let i = 0; i < copied; i++) out[size + i] = out[from + i];
      if (!known) out[size + entryLength - 1] = out[size];
    }
    if (previous >= 0 && next < 4096) {
      start[next] = size - length[previous];
      length[next++] = length[previous] + 1;
    }
    if (next + 1 >= 1 << width && width < 12) width++;
    size += entryLength;
    previous = code;
  }
  return out.slice(0, size).buffer;
}
// LZW tiles are decoded on a few workers, in parallel and without stalling the page; the page decodes them itself if workers fail
const lzwWorkers = (() => {
  try {
    const code = `${decodeLZW}\nonmessage = ({data: {id, buffer}}) => { try { const out = decodeLZW(buffer); postMessage({id, out}, [out]); } catch (error) { postMessage({id, error: String(error)}); } };`;
    const url = URL.createObjectURL(new Blob([code], {type: "text/javascript"}));
    return Array.from({length: Math.min(4, navigator.hardwareConcurrency || 2)}, () => {
      const worker = Object.assign(new Worker(url), {jobs: new Map()});
      worker.onmessage = ({data: {id, out, error}}) => {
        const {resolve, reject} = worker.jobs.get(id);
        worker.jobs.delete(id);
        error ? reject(new Error(error)) : resolve(out);
      };
      return worker;
    });
  } catch { return []; }
})();
let lzwJobs = 0;
class LZWDecoder extends GeoTIFF.BaseDecoder {
  decodeBlock(buffer) {
    if (!lzwWorkers.length) return decodeLZW(buffer);
    const worker = lzwWorkers.reduce((least, worker) => worker.jobs.size < least.jobs.size ? worker : least);
    const id = ++lzwJobs;
    return new Promise((resolve, reject) => {
      worker.jobs.set(id, {resolve, reject});
      worker.postMessage({id, buffer});
    });
  }
}
GeoTIFF.addDecoder(5, async () => LZWDecoder);

// Aperio SVS tiles are JPEG 2000 codestreams (33003 YCbCr, 33005 RGB); OpenJPEG returns them as interleaved RGB, upsampling chroma itself
let jpeg2000 = null;
class JPEG2000Decoder extends GeoTIFF.BaseDecoder {
  async decodeBlock(buffer) {
    jpeg2000 ??= fetch("https://cdn.jsdelivr.net/npm/@cornerstonejs/codec-openjpeg@1.3.6/dist/openjpegwasm_decode.wasm", {integrity: "sha384-vnERhjKq0JjqCuNAa/LFmVQcF6vG6mYNF49WJQCnRMAV/t9yMtqThwjxHTJ6uE4D"})
      .then(response => response.arrayBuffer())
      .then(wasmBinary => OpenJPEGWASM({wasmBinary, print: () => {}, printErr: () => {}}))
      .then(codec => new codec.J2KDecoder());
    const decoder = await jpeg2000;
    const codestream = new Uint8Array(buffer);
    decoder.getEncodedBuffer(codestream.length).set(codestream);
    decoder.decode();
    return decoder.getDecodedBuffer().slice().buffer;
  }
}
for (const compression of [33003, 33005]) GeoTIFF.addDecoder(compression, async () => JPEG2000Decoder);

export const TIFF_TILE = 512;  // screen tiles, px per side
const OVERVIEW_BYTES = 64e6;  // stored levels up to this size (RGB) are decoded whole, once, for zoomed-out tiles
// tile sources are told apart by a number in their tiles' cache keys
let sourceCount = 0;
export const nextSourceId = () => ++sourceCount;

const tileRGBA = (rgb, width, height) => {
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) [rgba[j], rgba[j + 1], rgba[j + 2]] = [rgb[i], rgb[i + 1], rgb[i + 2]];
  return new ImageData(rgba, width, height);
};

// a stored level's pixels in [left, right) x [top, bottom) as RGBA. 8-bit interleaved tiles are decoded and copied in directly:
// readRasters reads every sample through a DataView call, a third of the time spent on a tile.
// Screen tiles rarely line up with stored ones, so neighbours share stored tiles: the last ones decoded are kept
const DECODED_TILES = 48;  // ~0.8 MB each for 512 px RGB
const decodedTiles = new Map();
let imageCount = 0;
function decodedTile(image, tx, ty, decoder) {
  const key = `${image.key ??= ++imageCount}/${tx}/${ty}`;
  let tile = decodedTiles.get(key);
  decodedTiles.delete(key);
  tile ??= image.getTileOrStrip(tx, ty, 0, decoder).then(({data}) => new Uint8Array(data));
  tile.catch(() => decodedTiles.delete(key));
  decodedTiles.set(key, tile);
  if (decodedTiles.size > DECODED_TILES) decodedTiles.delete(decodedTiles.keys().next().value);
  return tile;
}
async function readRGBA(image, left, top, right, bottom) {
  const directory = image.fileDirectory;
  const samples = image.getSamplesPerPixel();
  const bytes = [...Array(samples).keys()].every(sample => image.getBitsPerSample(sample) === 8 && image.getSampleFormat(sample) === 1);
  if (!image.isTiled || image.planarConfiguration !== 1 || samples < 3 || !bytes)
    return tileRGBA(await image.readRasters({window: [left, top, right, bottom], samples: [0, 1, 2], interleave: true}), right - left, bottom - top);
  const [tileWidth, tileHeight] = [image.getTileWidth(), image.getTileHeight()];
  image.decoder ??= GeoTIFF.getDecoder(directory.getValue("Compression") ?? 1, {
    tileWidth, tileHeight, planarConfiguration: 1, bitsPerSample: directory.getValue("BitsPerSample"),
    predictor: directory.getValue("Predictor") ?? 1, JPEGTables: directory.getValue("JPEGTables"), samplesPerPixel: samples,
  });
  const decoder = await image.decoder;
  const [width, height] = [right - left, bottom - top];
  const rgba = new Uint8ClampedArray(width * height * 4);
  const reads = [];
  for (let ty = Math.floor(top / tileHeight); ty * tileHeight < bottom; ty++)
    for (let tx = Math.floor(left / tileWidth); tx * tileWidth < right; tx++)
      reads.push(decodedTile(image, tx, ty, decoder).then(tile => {
        const [x0, x1] = [Math.max(left, tx * tileWidth), Math.min(right, (tx + 1) * tileWidth)];
        for (let y = Math.max(top, ty * tileHeight); y < Math.min(bottom, (ty + 1) * tileHeight); y++) {
          let from = ((y - ty * tileHeight) * tileWidth + x0 - tx * tileWidth) * samples, to = ((y - top) * width + x0 - left) * 4;
          for (let x = x0; x < x1; x++, from += samples, to += 4) {
            rgba[to] = tile[from];
            rgba[to + 1] = tile[from + 1];
            rgba[to + 2] = tile[from + 2];
            rgba[to + 3] = 255;
          }
        }
      }));
  await Promise.all(reads);
  return new ImageData(rgba, width, height);
}

// zoomed-out tiles each need many stored tiles of a small level; re-reading and decoding them per screen tile stalls WebKit.
// Such a level is decoded once into a bitmap instead, kept for the last two slides shown (side-by-side compare)
const overviewBitmaps = [];
function overviewBitmap(image) {
  let entry = overviewBitmaps.find(entry => entry.image === image);
  if (!entry) {
    const [width, height] = [image.getWidth(), image.getHeight()];
    entry = {image, bitmap: readRGBA(image, 0, 0, width, height).then(pixels => createImageBitmap(pixels))};
    entry.bitmap.catch(() => overviewBitmaps.splice(overviewBitmaps.indexOf(entry), 1));
    overviewBitmaps.unshift(entry);
    overviewBitmaps.splice(2).forEach(({bitmap}) => bitmap.then(bitmap => bitmap.close(), () => {}));
  }
  return entry.bitmap;
}

export async function openTIFF(file) {
  const tiff = await GeoTIFF.fromBlob(file);
  tiff.parser.eager = true;  // geotiff.js's lazy reads garble BigTIFF offset arrays
  const full = await tiff.getImage(0);
  const [width, height] = [full.getWidth(), full.getHeight()];
  const images = [full];
  for (const offset of full.fileDirectory.getValue("SubIFDs") ?? [])
    images.push(new GeoTIFF.GeoTIFFImage(await tiff.parser.parseFileDirectoryAt(Number(offset)), tiff.littleEndian, tiff.cache, tiff.source));
  for (let i = 1; i < await tiff.getImageCount(); i++) images.push(await tiff.getImage(i));
  // geotiff.js expects per-sample SampleFormat/BitsPerSample arrays, but writers may store one value for all
  for (const {fileDirectory} of images) {
    const getValue = fileDirectory.getValue.bind(fileDirectory);
    const samples = getValue("SamplesPerPixel") ?? 1;
    fileDirectory.getValue = tag => {
      const value = getValue(tag);
      return ["SampleFormat", "BitsPerSample"].includes(tag) && value?.length < samples ? Array(samples).fill(value[0]) : value;
    };
  }
  const levels = images
    .filter(image => Math.abs(image.getHeight() - height * image.getWidth() / width) < 2)  // not label or macro images, whose shape is only close
    .map(image => ({image, downsample: width / image.getWidth()}))
    .sort((a, b) => a.downsample - b.downsample);

  const maxLevel = Math.ceil(Math.log2(Math.max(width, height)));
  const source = new OpenSeadragon.TileSource({width, height, tileSize: TIFF_TILE, tileOverlap: 0, minLevel: 0, maxLevel});
  const id = nextSourceId();
  source.getTileUrl = (level, x, y) => `tiff${id}/${level}/${x}/${y}`;  // only a cache key
  source.downloadTileAbort = () => {};
  source.downloadTileStart = async job => {
    const [level, x, y] = job.src.split("/").slice(1).map(Number);
    const downsample = 2 ** (maxLevel - level);
    const {image, downsample: stored} = levels.findLast(({downsample: stored}) => stored <= downsample * 1.01) ?? levels[0];
    const [x0, y0] = [x * TIFF_TILE * downsample, y * TIFF_TILE * downsample];
    const [x1, y1] = [Math.min(width, x0 + TIFF_TILE * downsample), Math.min(height, y0 + TIFF_TILE * downsample)];
    const [left, top] = [Math.floor(x0 / stored), Math.floor(y0 / stored)];
    const right = Math.max(left + 1, Math.min(image.getWidth(), Math.round(x1 / stored)));
    const bottom = Math.max(top + 1, Math.min(image.getHeight(), Math.round(y1 / stored)));
    const [tileWidth, tileHeight] = [Math.ceil((x1 - x0) / downsample), Math.ceil((y1 - y0) / downsample)];
    try {
      if (image.getWidth() * image.getHeight() * 3 <= OVERVIEW_BYTES) {
        const canvas = new OffscreenCanvas(tileWidth, tileHeight), context = canvas.getContext("2d");
        context.imageSmoothingQuality = "high";
        context.drawImage(await overviewBitmap(image), x0 / stored, y0 / stored, (x1 - x0) / stored, (y1 - y0) / stored, 0, 0, tileWidth, tileHeight);
        return job.finish(canvas.transferToImageBitmap());
      }
      const bitmap = await createImageBitmap(await readRGBA(image, left, top, right, bottom));
      if (right - left === tileWidth && bottom - top === tileHeight) return job.finish(bitmap);
      // between stored levels the read is scaled down on the canvas, which is faster than geotiff.js's resampling
      const canvas = new OffscreenCanvas(tileWidth, tileHeight), context = canvas.getContext("2d");
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, tileWidth, tileHeight);
      bitmap.close();
      job.finish(canvas.transferToImageBitmap());
    } catch (error) {
      job.finish(null, null, error.message);
    }
  };

  // level-0 region [x0, x1) x [y0, y1) drawn into a context of the given size from the finest stored level no finer than needed
  async function drawRegion(context, x0, y0, x1, y1, outWidth, outHeight) {
    const scale = (x1 - x0) / outWidth;
    const {image, downsample: stored} = levels.findLast(({downsample: stored}) => stored <= scale * 1.01) ?? levels[0];
    const [left, top] = [Math.floor(x0 / stored), Math.floor(y0 / stored)];
    const right = Math.max(left + 1, Math.min(image.getWidth(), Math.ceil(x1 / stored)));
    const bottom = Math.max(top + 1, Math.min(image.getHeight(), Math.ceil(y1 / stored)));
    const bitmap = await createImageBitmap(await readRGBA(image, left, top, right, bottom));
    context.drawImage(bitmap, (left * stored - x0) / scale, (top * stored - y0) / scale, (right - left) * stored / scale, (bottom - top) * stored / scale);
    bitmap.close();
  }

  // microns per px from the TIFF resolution tags (unit 2 = inch, 3 = cm), for the magnification readout,
  // and as OpenSlide reads it (a float32 resolution) for nucleus detection, so blocks are resampled as predict_roi.py does
  const directory = full.fileDirectory;
  const [numerator, denominator] = directory.hasTag("XResolution") ? directory.getValue("XResolution") : [0, 1];
  const unit = directory.hasTag("ResolutionUnit") ? directory.getValue("ResolutionUnit") : 2;
  const pxPerUnit = numerator / denominator;
  const hasMpp = pxPerUnit > 1 && unit > 1;
  const mpp = hasMpp ? (unit === 3 ? 1e4 : 25400) / pxPerUnit : null;
  const inferenceMpp = hasMpp ? (unit === 3 ? 1e4 : 25400) / Math.fround(pxPerUnit) : null;
  // Aperio SVS keeps it in the description instead, which OpenSlide reads as is
  const aperioMpp = Number(String(directory.getValue("ImageDescription") ?? "").match(/^Aperio[^]*\|\s*MPP\s*=\s*([\d.]+)/)?.[1]) || null;
  // what the scanner wrote about the scan: Aperio fields in the description, OME-XML, or plain TIFF tags
  const description = String(directory.getValue("ImageDescription") ?? "");
  const aperio = description.startsWith("Aperio") ? Object.fromEntries(description.split("|").slice(1).map(field => [field.slice(0, field.indexOf("=")).trim(), field.slice(field.indexOf("=") + 1).trim()])) : null;
  const ome = description.includes("<OME") ? new DOMParser().parseFromString(description, "application/xml") : null;
  const omeValue = (element, attribute) => ome?.querySelector(element)?.getAttribute(attribute);
  const tag = name => directory.hasTag(name) ? String(directory.getValue(name)).replace(/\0/g, "").trim() || null : null;
  const metadata = metadataRows({
    format: [aperio ? "Aperio SVS" : ome ? "OME-TIFF" : "TIFF", TIFF_COMPRESSIONS[directory.getValue("Compression")]].filter(Boolean).join(", "),
    width, height, mpp: aperioMpp ?? mpp, levels: levels.length, bytes: file.size,
    objective: aperio?.AppMag ?? omeValue("Objective", "NominalMagnification"),
    scanner: aperio?.["ScanScope ID"] ? `Aperio ScanScope ${aperio["ScanScope ID"]}` : [tag("Make"), tag("Model")].filter(Boolean).join(" ") || [omeValue("Microscope", "Manufacturer"), omeValue("Microscope", "Model")].filter(Boolean).join(" "),
    scanned: aperio?.Date ? `${aperio.Date} ${aperio.Time ?? ""}`.trim() : ome?.querySelector("AcquisitionDate")?.textContent ?? tag("DateTime"),
    original: aperio?.Filename ?? omeValue("UUID", "FileName"),
    software: tag("Software") ?? (aperio && description.split(/\r?\n/)[0].trim()),
  });
  return {width, height, mpp: aperioMpp ?? mpp, metadata, inferenceMpp: aperioMpp ?? inferenceMpp, image: full, drawRegion, source};
}
