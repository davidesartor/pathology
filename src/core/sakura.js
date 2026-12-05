import {metadataRows} from "./metadata.js";
import {nextImageId, pyramidSource, readLevel, regionReader} from "./pyramid.js";
import {openSQLite} from "./sqlite.js";

// a Sakura SVSlide file is an SQLite database. Each tile is three gray JPEGs, red, green and blue, stored under an id
// "T;x|y;downsample;colour;focal plane" in a table the DataManagerSQLiteConfigXPO table names; the label, macro and thumbnail photos
// are JPEGs in the slide's tables. The middle focal plane is read. The layout follows OpenSlide's sakura reader
export const SAKURA_TILE_CACHE = 64;
export async function openSakura(file) {
  const db = await openSQLite(file);
  if (!db) throw new Error("not an SQLite file");
  let tableName = null;
  for await (const row of db.objects("DataManagerSQLiteConfigXPO")) tableName ??= row.TableName;
  const table = db.tables.get(String(tableName).toLowerCase());
  if (!table) throw new Error("the slide's tile table is missing");
  const idColumn = table.columns.findIndex(({name}) => name.toLowerCase() === "id"), dataColumn = table.columns.findIndex(({name}) => name.toLowerCase() === "data");
  // the id index, if there is one, finds a tile's row; else every row's id is read once
  const index = db.indexes.find(index => index.table === String(tableName).toLowerCase() && (!index.sql || /\(\s*["[`]?id["\]`]?\s*(,|\))/i.test(index.sql)));
  const ids = [], rowids = new Map();
  if (index) for await (const key of db.keys(index.root)) ids.push(key[0]);
  else for await (const [rowid, values] of db.rows(table.root, true)) { rowids.set(values[idColumn], rowid); ids.push(values[idColumn]); }
  const data = async id => {
    const rowid = index ? await db.lookup(index.root, id) : rowids.get(id);
    if (rowid == null) return null;
    return (await db.row(table.root, rowid))?.[dataColumn] ?? null;
  };
  const text = value => typeof value === "string" ? value : value ? new TextDecoder().decode(value) : null;
  if (text(await data("++MagicBytes"))?.replace(/\0+$/, "") !== "SVGigaPixelImage") throw new Error("not a Sakura SVSlide file");
  const header = await data("Header");
  if (!header || header.length < 20) throw new Error("the slide has no header");
  const headerView = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const [tileSize, width, height, planes] = [0, 4, 8, 16].map(at => headerView.getUint32(at, true));
  const plane = Math.floor(planes / 2) + planes % 2 - 1;
  // the levels are the downsamples tiles exist at
  const downsamples = [...new Set(ids.map(id => id?.match?.(/^T;\d+\|\d+;(\d+);[0-2];0$/)?.[1]).filter(Boolean).map(Number))]
    .filter(downsample => downsample > 0 && !(downsample & (downsample - 1))).sort((a, b) => a - b);
  if (!downsamples.length) throw new Error("the slide has no tiles");
  const decoded = new Map(), key = nextImageId();
  const tile = (downsample, column, row) => {
    const id = `${key}/${downsample}/${column}/${row}`;
    let bitmap = decoded.get(id);
    decoded.delete(id);
    bitmap ??= (async () => {
      const channels = await Promise.all([0, 1, 2].map(async colour => {
        const jpeg = await data(`T;${column * tileSize * downsample}|${row * tileSize * downsample};${downsample};${colour};${plane}`);
        if (!jpeg) return null;
        const bitmap = await createImageBitmap(new Blob([jpeg], {type: "image/jpeg"}), {colorSpaceConversion: "none"});
        const context = new OffscreenCanvas(tileSize, tileSize).getContext("2d", {willReadFrequently: true});
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        return context.getImageData(0, 0, tileSize, tileSize).data;
      }));
      if (channels.some(channel => !channel)) return null;  // a tile not scanned
      const rgba = new Uint8ClampedArray(tileSize * tileSize * 4);
      for (let i = 0; i < rgba.length; i += 4) [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]] = [channels[0][i], channels[1][i], channels[2][i], 255];
      return createImageBitmap(new ImageData(rgba, tileSize, tileSize));
    })();
    bitmap.catch(() => decoded.delete(id));
    decoded.set(id, bitmap);
    if (decoded.size > SAKURA_TILE_CACHE) decoded.delete(decoded.keys().next().value);
    return bitmap;
  };
  const levels = downsamples.map(downsample => {
    const [levelWidth, levelHeight] = [Math.floor(width / downsample), Math.floor(height / downsample)];
    return {downsample, image: {
      getWidth: () => levelWidth, getHeight: () => levelHeight,
      async read(left, top, right, bottom) {
        const canvas = new OffscreenCanvas(right - left, bottom - top), context = canvas.getContext("2d");
        context.fillStyle = "white";
        context.fillRect(0, 0, right - left, bottom - top);
        const reads = [];
        for (let row = Math.floor(top / tileSize); row * tileSize < bottom; row++)
          for (let column = Math.floor(left / tileSize); column * tileSize < right; column++)
            reads.push(tile(downsample, column, row).then(bitmap => bitmap && context.drawImage(bitmap, column * tileSize - left, row * tileSize - top)));
        await Promise.all(reads);
        return canvas.transferToImageBitmap();
      },
    }};
  });
  const {source, drawRegion} = pyramidSource(width, height, levels, readLevel);

  // the slide's and its scan's rows, and the photos they point to
  const first = async name => { try { for await (const row of db.objects(name)) return row; } catch {} return null; };
  const slide = await first("SVSlideDataXPO"), scan = await first("SVHRScanDataXPO");
  const mpp = Number(scan?.ResolutionMmPerPix) * 1000 || null;
  const metadata = metadataRows({
    format: "Sakura SVSlide, JPEG", width, height, mpp, levels: levels.length, bytes: file.size,
    objective: Number(scan?.NominalLensMagnification) || null, scanned: text(slide?.Date), original: text(slide?.SlideId),
    software: text(await data("++VersionBytes"))?.replace(/\0+$/, ""),
  });
  const associated = [];
  const images = db.tables.has("svscannedimagedataxpo") ? await (async () => { const all = new Map(); for await (const row of db.objects("SVScannedImageDataXPO")) all.set(row.OID, row.Image); return all; })() : new Map();
  for (const [name, jpeg] of [["label", images.get(slide?.m_labelScan)], ["macro", images.get(slide?.m_overviewScan)], ["thumbnail", scan?.ThumbnailImage]])
    if (jpeg instanceof Uint8Array && jpeg.length) associated.push([name, new Blob([jpeg], {type: "image/jpeg"})]);
  return {width, height, mpp, metadata, associated, inferenceMpp: mpp, image: regionReader(drawRegion), drawRegion, source};
}
