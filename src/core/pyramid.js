// reading stored pyramid levels: TIFF tiles decoded once and kept, and the screen tiles and region reads every reader serves from its levels

export const TIFF_TILE = 512;
export const OVERVIEW_BYTES = 64e6;  // stored levels up to this size (RGB) are decoded whole, once, for zoomed-out tiles
// tile sources are told apart by a number in their tiles' cache keys, and stored levels by one in their decoded tiles'
let sourceCount = 0;
export const nextSourceId = () => ++sourceCount;

export const tileRGBA = (rgb, width, height) => {
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) [rgba[j], rgba[j + 1], rgba[j + 2]] = [rgb[i], rgb[i + 1], rgb[i + 2]];
  return new ImageData(rgba, width, height);
};

// a stored level's pixels in [left, right) x [top, bottom) as RGBA. 8-bit interleaved tiles are decoded and copied in directly:
// readRasters reads every sample through a DataView call, a third of the time spent on a tile.
// Screen tiles rarely line up with stored ones, so neighbours share stored tiles: the last ones decoded are kept
export const DECODED_TILES = 48;  // ~0.8 MB each for 512 px RGB
export const decodedTiles = new Map();
let imageCount = 0;
export const nextImageId = () => ++imageCount;
// white, in the colour space the tiles decode to (YCbCr JPEGs are converted after); further samples (alpha) opaque
export function blankTile(image) {
  const samples = image.getSamplesPerPixel(), directory = image.fileDirectory;
  const ycbcr = directory.getValue("PhotometricInterpretation") === 6 && directory.getValue("Compression") === 7;
  const tile = new Uint8Array(image.getTileWidth() * image.getTileHeight() * samples).fill(255);
  if (ycbcr) for (let i = 0; i < tile.length; i += samples) tile[i + 1] = tile[i + 2] = 128;
  return tile;
}
export function decodedTile(image, tx, ty, decoder) {
  const key = `${image.key ??= nextImageId()}/${tx}/${ty}`;
  let tile = decodedTiles.get(key);
  decodedTiles.delete(key);
  // a tile left out of the file (byte count 0), as Philips writes where nothing was scanned, is blank
  const counts = image.isTiled && image.fileDirectory.getValue("TileByteCounts");
  if (counts && Number(counts[ty * Math.ceil(image.getWidth() / image.getTileWidth()) + tx]) === 0)
    tile ??= Promise.resolve(blankTile(image));
  tile ??= image.getTileOrStrip(tx, ty, 0, decoder).then(({data}) => new Uint8Array(data));
  tile.catch(() => decodedTiles.delete(key));
  decodedTiles.set(key, tile);
  if (decodedTiles.size > DECODED_TILES) decodedTiles.delete(decodedTiles.keys().next().value);
  return tile;
}
// geotiff.js's JPEG decoder returns the components as stored. Aperio's RGB-tagged JPEGs are stored as RGB, but JPEGs tagged YCbCr
// (photometric 6), as other scanners and converters write them, are converted here as JPEG defines it, or they turn red
export function fromYCbCr(rgba) {
  for (let i = 0; i < rgba.length; i += 4) {
    const [y, cb, cr] = [rgba[i], rgba[i + 1] - 128, rgba[i + 2] - 128];
    rgba[i] = y + 1.402 * cr;
    rgba[i + 1] = y - 0.344136 * cb - 0.714136 * cr;
    rgba[i + 2] = y + 1.772 * cb;
  }
  return rgba;
}
export async function readRGBA(image, left, top, right, bottom) {
  const pixels = await readStoredRGBA(image, left, top, right, bottom);
  const directory = image.fileDirectory;
  if (directory.getValue("PhotometricInterpretation") === 6 && directory.getValue("Compression") === 7) fromYCbCr(pixels.data);
  return pixels;
}
export async function readStoredRGBA(image, left, top, right, bottom) {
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
export const overviewBitmaps = [];
export function overviewBitmap(image, readBitmap) {
  let entry = overviewBitmaps.find(entry => entry.image === image);
  if (!entry) {
    const [width, height] = [image.getWidth(), image.getHeight()];
    entry = {image, bitmap: readBitmap(image, 0, 0, width, height)};
    entry.bitmap.catch(() => overviewBitmaps.splice(overviewBitmaps.indexOf(entry), 1));
    overviewBitmaps.unshift(entry);
    overviewBitmaps.splice(2).forEach(({bitmap}) => bitmap.then(bitmap => bitmap.close(), () => {}));
  }
  return entry.bitmap;
}

// the screen tiles and region reads of a pyramid of stored levels ({image, downsample}, finest first), each from the finest level
// no finer than it needs; readBitmap(image, left, top, right, bottom) returns that window of a stored level as a bitmap
export function pyramidSource(width, height, levels, readBitmap) {
  // a smallest level that is still large (a slide stored without a pyramid, a VMS map) gets smaller copies for zoomed-out views
  levels = [...levels];
  const readStored = readBitmap;
  readBitmap = (image, ...window) => image.read ? image.read(...window) : readStored(image, ...window);
  while (Math.max(levels.at(-1).image.getWidth(), levels.at(-1).image.getHeight()) > REDUCED_ABOVE) {
    const image = reducedLevel(levels.at(-1).image, 4, readBitmap);
    levels.push({image, downsample: width / image.getWidth()});
  }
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
        // a stored level's size is rounded down: the slide's last fraction of a px is stretched from its last row and column
        const [sx, sy] = [x0 / stored, y0 / stored];
        const [sw, sh] = [Math.min((x1 - x0) / stored, image.getWidth() - sx), Math.min((y1 - y0) / stored, image.getHeight() - sy)];
        context.drawImage(await overviewBitmap(image, readBitmap), sx, sy, sw, sh, 0, 0, tileWidth, tileHeight);
        return job.finish(canvas.transferToImageBitmap());
      }
      const bitmap = await readBitmap(image, left, top, right, bottom);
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
    const bitmap = await readBitmap(image, left, top, right, bottom);
    context.drawImage(bitmap, (left * stored - x0) / scale, (top * stored - y0) / scale, (right - left) * stored / scale, (bottom - top) * stored / scale);
    bitmap.close();
  }
  return {source, drawRegion};
}

// a stored level's window as a bitmap: a TIFF directory, or a level made of several pieces (Leica regions, stitched Ventana tiles)
export const tiffBitmap = async (image, ...window) => createImageBitmap(await readRGBA(image, ...window));
export const readLevel = (image, ...window) => image.read ? image.read(...window) : tiffBitmap(image, ...window);
// a whole TIFF directory (a label or macro photo) as a PNG, for the slide info box
export async function imageBlob(image) {
  const bitmap = await tiffBitmap(image, 0, 0, image.getWidth(), image.getHeight());
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvas.convertToBlob({type: "image/png"});
}
export const xmlDocument = text => {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  return doc.querySelector("parsererror") ? null : doc;
};
export const tiffText = (image, tag) => {
  const value = image.fileDirectory.hasTag(tag) ? image.fileDirectory.getValue(tag) : null;
  return (value == null ? "" : typeof value === "string" ? value : new TextDecoder().decode(Uint8Array.from(value))).replace(/\0+$/, "");
};
export const childText = (node, selector) => node?.querySelector(selector)?.textContent.trim() || null;

// a copy of a level `factor` times smaller, made once when first read, by reading the level a piece at a time: zoomed-out views of
// slides whose smallest stored level is large use it, rather than reading most of that level for each screen tile
export const REDUCED_ABOVE = 4096;  // px, the longer side
export function reducedLevel(image, factor, readBitmap) {
  const [width, height] = [Math.ceil(image.getWidth() / factor), Math.ceil(image.getHeight() / factor)];
  const STEP = 512 * factor;
  let whole = null;
  const make = async () => {
    const canvas = new OffscreenCanvas(width, height), context = canvas.getContext("2d");
    context.imageSmoothingQuality = "high";
    for (let y = 0; y < image.getHeight(); y += STEP)
      for (let x = 0; x < image.getWidth(); x += STEP) {
        const [x1, y1] = [Math.min(image.getWidth(), x + STEP), Math.min(image.getHeight(), y + STEP)];
        const bitmap = await readBitmap(image, x, y, x1, y1);
        context.drawImage(bitmap, x / factor, y / factor, (x1 - x) / factor, (y1 - y) / factor);
        bitmap.close();
      }
    return canvas.transferToImageBitmap();
  };
  return {
    getWidth: () => width, getHeight: () => height,
    async read(left, top, right, bottom) {
      whole ??= make();
      whole.catch(() => { whole = null; });
      const canvas = new OffscreenCanvas(right - left, bottom - top);
      canvas.getContext("2d").drawImage(await whole, left, top, right - left, bottom - top, 0, 0, right - left, bottom - top);
      return canvas.transferToImageBitmap();
    },
  };
}
// a level made of stored levels (TIFF directories, JPEGs) placed at whole px offsets on a blank (white) slide
export function compositeLevel(width, height, areas) {
  return {
    getWidth: () => width, getHeight: () => height,
    async read(left, top, right, bottom) {
      const canvas = new OffscreenCanvas(right - left, bottom - top), context = canvas.getContext("2d");
      context.fillStyle = "white";
      context.fillRect(0, 0, right - left, bottom - top);
      await Promise.all(areas.map(async ({image, x, y}) => {
        const [x0, y0] = [Math.max(left, x), Math.max(top, y)];
        const [x1, y1] = [Math.min(right, x + image.getWidth()), Math.min(bottom, y + image.getHeight())];
        if (x1 <= x0 || y1 <= y0) return;
        const bitmap = await readLevel(image, x0 - x, y0 - y, x1 - x, y1 - y);
        context.drawImage(bitmap, x0 - left, y0 - top);
        bitmap.close();
      }));
      return canvas.transferToImageBitmap();
    },
  };
}

// Ventana (Roche) BIF: levels are directories described "level=N mag=M". Older iScan scanners store camera tiles that overlap,
// joined as the level-0 XML says: each tile is placed at a whole number of average advances (tile size less the average overlap),

// level-0 RGB of a window, as geotiff.js's readRasters gives it, for readers whose levels are not one TIFF directory
export const regionReader = drawRegion => ({
  async readRasters({window: [left, top, right, bottom]}) {
    const canvas = new OffscreenCanvas(right - left, bottom - top), context = canvas.getContext("2d", {willReadFrequently: true});
    await drawRegion(context, left, top, right, bottom, right - left, bottom - top);
    const rgba = context.getImageData(0, 0, right - left, bottom - top).data;
    const rgb = new Uint8Array(rgba.length / 4 * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) [rgb[j], rgb[j + 1], rgb[j + 2]] = [rgba[i], rgba[i + 1], rgba[i + 2]];
    return rgb;
  },
});
