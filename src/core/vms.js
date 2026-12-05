import {metadataRows} from "./metadata.js";
import {parseINI} from "./mrxs.js";
import {jpegLevel} from "./ndpi.js";
import {compositeLevel, pyramidSource, readLevel, regionReader} from "./pyramid.js";

// Hamamatsu VMS and VMU slides: an index file (.vms, .vmu) naming the full-resolution images (a grid of them in VMS), a map image at low
// resolution and a macro photo, all in one folder. VMS images are JPEGs read in blocks of restart intervals, as NDPI levels are; VMU images
// are NGR files: 12-bit RGB in 16-bit samples, stored in columns. Other focal planes are left out. The layout follows OpenSlide's hamamatsu reader
export async function ngrLevel(file) {
  const head = new DataView(await file.slice(0, 28).arrayBuffer());
  if (head.byteLength < 28 || head.getUint8(0) !== 71 || head.getUint8(1) !== 78) throw new Error(`${file.name} is not an NGR image`);
  const [width, height, columnWidth, start] = [head.getInt32(4, true), head.getInt32(8, true), head.getInt32(12, true), head.getInt32(24, true)];
  if (width <= 0 || height <= 0 || columnWidth <= 0 || start <= 0) throw new Error(`${file.name} has a bad NGR header`);
  return {
    getWidth: () => width, getHeight: () => height,
    async read(left, top, right, bottom) {
      const [outWidth, outHeight] = [right - left, bottom - top];
      const rgba = new Uint8ClampedArray(outWidth * outHeight * 4).fill(255);
      const reads = [];
      for (let column = Math.floor(left / columnWidth); column * columnWidth < right; column++) {
        const offset = start + (column * height + top) * columnWidth * 6;
        reads.push(file.slice(offset, offset + outHeight * columnWidth * 6).arrayBuffer().then(buffer => {
          const samples = new Uint16Array(buffer, 0, buffer.byteLength >> 1);
          const [x0, x1] = [Math.max(left, column * columnWidth), Math.min(right, (column + 1) * columnWidth)];
          for (let y = 0; y < outHeight; y++)
            for (let x = x0; x < x1; x++) {
              const from = (y * columnWidth + x - column * columnWidth) * 3, to = (y * outWidth + x - left) * 4;
              rgba[to] = samples[from] >> 4;
              rgba[to + 1] = samples[from + 1] >> 4;
              rgba[to + 2] = samples[from + 2] >> 4;
            }
        }));
      }
      await Promise.all(reads);
      return createImageBitmap(new ImageData(rgba, outWidth, outHeight));
    },
  };
}
export async function openVMS(files, index) {
  const ini = parseINI(await index.text());
  const vmu = !!ini["Uncompressed Virtual Microscope Specimen"];
  const group = ini["Virtual Microscope Specimen"] ?? ini["Uncompressed Virtual Microscope Specimen"];
  if (!group) throw new Error(`${index.name} is not a Hamamatsu VMS or VMU file`);
  const file = name => files.get(String(name).toLowerCase()) ?? (() => { throw new Error(`${name} is missing: a ${vmu ? "VMU" : "VMS"} slide is a folder, so use Open folder`); })();
  const [columns, rows] = vmu ? [1, 1] : [Number(group.NoJpegColumns), Number(group.NoJpegRows)];
  if (!(columns >= 1 && rows >= 1)) throw new Error(`${index.name} does not say how many images it has`);
  // ImageFile, ImageFile(z), ImageFile(x,y) or ImageFile(z,x,y)
  const names = [];
  for (const [key, value] of Object.entries(group)) {
    const suffix = key.match(/^ImageFile(?:\(([-\d,\s]*)\))?$/);
    if (!suffix) continue;
    const numbers = suffix[1] ? suffix[1].split(",").map(Number) : [];
    const [layer, column, row] = numbers.length === 1 ? [numbers[0], 0, 0] : numbers.length === 2 ? [0, ...numbers] : numbers.length === 3 ? numbers : [0, 0, 0];
    if (layer === 0 && column < columns && row < rows) names[row * columns + column] = value;
  }
  if (names.filter(Boolean).length !== columns * rows) throw new Error(`${index.name} does not name all its images`);
  const read = vmu ? image => ngrLevel(file(image)) : image => { const jpeg = file(image); return jpegLevel(jpeg, 0, jpeg.size); };
  const images = await Promise.all(names.map(read));
  // the grid's images placed side by side: their widths along the first row, heights down the first column
  const xs = [0], ys = [0];
  for (let c = 0; c < columns; c++) xs.push(xs[c] + images[c].getWidth());
  for (let r = 0; r < rows; r++) ys.push(ys[r] + images[r * columns].getHeight());
  const [width, height] = [xs[columns], ys[rows]];
  const base = images.length === 1 ? images[0] : compositeLevel(width, height, images.map((image, i) => ({image, x: xs[i % columns], y: ys[Math.floor(i / columns)]})));
  const levels = [{image: base, downsample: 1}];
  if (group.MapFile) {
    const map = await read(group.MapFile);
    levels.push({image: map, downsample: width / map.getWidth()});
  }
  const {source, drawRegion} = pyramidSource(width, height, levels, readLevel);

  const physical = Number(group.PhysicalWidth);
  const mpp = physical > 0 ? physical / (1000 * width) : null;
  const metadata = metadataRows({
    format: vmu ? "Hamamatsu VMU, uncompressed" : "Hamamatsu VMS, JPEG", width, height, mpp, levels: levels.length,
    bytes: [...files.values()].reduce((sum, file) => sum + file.size, 0), objective: Number(group.SourceLens) || null, original: group.Reference,
  });
  const macro = group.MacroImage && files.get(group.MacroImage.toLowerCase());
  const associated = macro ? [["macro", macro.slice(0, macro.size, "image/jpeg")]] : [];
  return {width, height, mpp, metadata, associated, inferenceMpp: mpp, image: regionReader(drawRegion), drawRegion, source};
}
