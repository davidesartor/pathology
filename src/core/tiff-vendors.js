import {childText, compositeLevel, imageBlob, tiffBitmap, tiffText, xmlDocument} from "./pyramid.js";

// what scanners other than Aperio and OME writers put in their TIFFs: Philips, Leica and Ventana (Roche) each keep the pyramid's layout in XML.
// Returns null for a TIFF none of them wrote. The layouts follow OpenSlide's readers
export async function vendorTIFF(images) {
  const full = images[0], description = tiffText(full, "ImageDescription");
  if (/<DataObject[^>]*ObjectType="DPUfsImport"/.test(description)) return philipsTIFF(images, xmlDocument(description));
  if (description.includes("leica-microsystems.com/scn")) return leicaTIFF(images, xmlDocument(description));
  const xmp = tiffText(full, "XMP");
  if (xmp.includes("iScan")) return ventanaTIFF(images, xmlDocument(xmp.slice(xmp.indexOf("<"))));
  return null;
}

// Philips: tiled directories are the levels, each padded to whole tiles; their true scale comes from the XML's pixel spacings.
// Tiles never scanned are left out of the file (byte count 0)
export async function philipsTIFF(images, xml) {
  const attribute = (node, name) => [...(node?.children ?? [])].find(child => child.tagName === "Attribute" && child.getAttribute("Name") === name);
  const scanned = [...(attribute(xml?.documentElement, "PIM_DP_SCANNED_IMAGES")?.querySelectorAll(":scope > Array > DataObject") ?? [])];
  const wsi = scanned.find(image => attribute(image, "PIM_DP_IMAGE_TYPE")?.textContent.trim() === "WSI");
  const spacings = [...(attribute(wsi, "PIIM_PIXEL_DATA_REPRESENTATION_SEQUENCE")?.querySelectorAll(":scope > Array > DataObject") ?? [])]
    .map(representation => attribute(representation, "DICOM_PIXEL_SPACING")?.textContent.match(/[\d.eE+-]+/g)?.map(Number) ?? []);
  const tiled = images.filter(image => image.isTiled);
  if (!tiled.length || spacings.length !== tiled.length || spacings.some(spacing => !(spacing[0] > 0))) return null;
  const levels = tiled.map((image, i) => ({image, downsample: i ? Math.round((spacings[i][0] / spacings[0][0] + spacings[i][1] / spacings[0][1]) / 2) : 1}));
  const value = name => attribute(wsi, name)?.textContent.replace(/"/g, " ").trim() || attribute(xml.documentElement, name)?.textContent.replace(/"/g, " ").trim() || null;
  const associated = [];
  for (const [name, type] of [["label", "LABELIMAGE"], ["macro", "MACROIMAGE"]]) {
    const data = attribute(scanned.find(image => attribute(image, "PIM_DP_IMAGE_TYPE")?.textContent.trim() === type), "PIM_DP_IMAGE_DATA")?.textContent.trim();
    const directory = images.find(image => !image.isTiled && tiffText(image, "ImageDescription").startsWith(name === "label" ? "Label" : "Macro"));
    if (data) associated.push([name, new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], {type: "image/jpeg"})]);
    else if (directory) associated.push([name, await imageBlob(directory)]);
  }
  const datetime = value("DICOM_ACQUISITION_DATETIME")?.match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/);
  return {
    format: "Philips TIFF", levels, mpp: (Number(value("DICOM_PIXEL_SPACING")?.split(/\s+/)[1]) || spacings[0][1]) * 1e3, associated,  // DICOM spacing is rows, then columns
    scanner: [value("DICOM_MANUFACTURER"), value("DICOM_MANUFACTURERS_MODEL_NAME")].filter(Boolean).join(" "),
    scanned: datetime && `${datetime[1]}-${datetime[2]}-${datetime[3]} ${datetime[4]}:${datetime[5]}:${datetime[6]}`,
    software: value("DICOM_SOFTWARE_VERSIONS"),
  };
}

// Leica SCN: the slide is the whole glass (the collection, in nm), with each scanned region a TIFF pyramid placed on it.
// Regions of one level are drawn onto it at their offsets; the rest is blank
export async function leicaTIFF(images, xml) {
  const collection = xml?.querySelector("scn > collection");
  if (!collection) return null;
  const [across, down] = [Number(collection.getAttribute("sizeX")), Number(collection.getAttribute("sizeY"))];
  const scans = [...collection.querySelectorAll(":scope > image")].map(node => {
    const view = node.querySelector(":scope > view"), number = name => Number(view?.getAttribute(name));
    const dimensions = [...node.querySelectorAll(":scope > pixels > dimension")]
      .filter(dimension => (dimension.getAttribute("z") ?? "0") === "0")
      .map(dimension => ({image: images[Number(dimension.getAttribute("ifd"))], width: Number(dimension.getAttribute("sizeX"))}))
      .sort((a, b) => b.width - a.width);
    const [x, y, width, height] = [number("offsetX"), number("offsetY"), number("sizeX"), number("sizeY")];
    return {
      node, x, y, width, dimensions, macro: x === 0 && y === 0 && width === across && height === down,
      brightfield: childText(node, "illuminationSource") === "brightfield",
    };
  });
  const main = scans.filter(scan => !scan.macro && scan.brightfield && scan.dimensions.every(dimension => dimension.image));
  if (!main.length || main.some(scan => scan.dimensions.length !== main[0].dimensions.length)) return null;
  const levels = main[0].dimensions.map((_, i) => {
    const nmPerPixel = Math.min(...main.map(scan => scan.width / scan.dimensions[i].width));
    const areas = main.map(scan => ({image: scan.dimensions[i].image, x: Math.trunc(scan.x / nmPerPixel), y: Math.trunc(scan.y / nmPerPixel)}));
    return {nmPerPixel, image: compositeLevel(Math.ceil(across / nmPerPixel), Math.ceil(down / nmPerPixel), areas)};
  });
  levels.forEach(level => level.downsample = level.nmPerPixel / levels[0].nmPerPixel);
  const macro = scans.find(scan => scan.macro && scan.brightfield)?.dimensions[0]?.image;
  const first = main[0].dimensions[0].image.fileDirectory;
  const [numerator, denominator] = first.hasTag("XResolution") ? first.getValue("XResolution") : [0, 1];
  const unit = first.hasTag("ResolutionUnit") ? first.getValue("ResolutionUnit") : 2;
  const resolution = numerator / denominator;
  return {
    format: "Leica SCN", levels, associated: macro ? [["macro", await imageBlob(macro)]] : [],
    mpp: resolution > 1 && unit > 1 ? (unit === 3 ? 1e4 : 25400) / resolution : levels[0].nmPerPixel / 1e3,
    objective: Number(childText(main[0].node, "objective")) || null,
    scanner: ["Leica", main[0].node.querySelector("device")?.getAttribute("model")].filter(Boolean).join(" "),
    scanned: childText(main[0].node, "creationDate"),
  };
}

export async function ventanaTIFF(images, xml) {
  const iscan = xml?.querySelector("iScan");
  if (!iscan) return null;
  const stored = images.map(image => ({image, fields: Object.fromEntries(tiffText(image, "ImageDescription").split(" ").map(pair => pair.split("=")))}))
    .filter(({image, fields}) => image.isTiled && fields.level !== undefined && Number(fields.mag) > 0)
    .sort((a, b) => Number(a.fields.level) - Number(b.fields.level));
  if (!stored.length) return null;
  const magnification = Number(stored[0].fields.mag);
  let levels = stored.map(({image, fields}) => ({image, downsample: magnification / Number(fields.mag)}));
  const stitching = ventanaStitching(levels[0].image);
  if (stitching) levels = levels.map(({image, downsample}) => ({downsample, image: stitchedLevel(image, downsample, stitching)}));
  const associated = [];
  for (const image of images) {
    const description = tiffText(image, "ImageDescription");
    if (/^Label[ _]Image/.test(description)) associated.push(["macro", await imageBlob(image)]);
    else if (description.startsWith("Thumbnail")) associated.push(["thumbnail", await imageBlob(image)]);
  }
  return {
    format: "Ventana BIF", levels, associated, mpp: Number(iscan.getAttribute("ScanRes")) || null,
    objective: Number(iscan.getAttribute("Magnification")) || null, scanner: iscan.getAttribute("ScannerModel"),
  };
}
export function ventanaStitching(image) {
  const xml = xmlDocument(tiffText(image, "XMP").replace(/^[^<]*/, ""));
  const infos = [...(xml?.querySelectorAll("EncodeInfo > SlideStitchInfo > ImageInfo") ?? [])];
  const origins = [...(xml?.querySelectorAll("EncodeInfo > AoiOrigin > *") ?? [])];
  if (!infos.length || infos.length !== origins.length) return null;
  const [tileWidth, tileHeight] = [image.getTileWidth(), image.getTileHeight()];
  const number = (node, name) => Number(node.getAttribute(name));
  const areas = [], totals = {x: 0, xWeight: 0, y: 0, yWeight: 0};
  let [overlapping, unknown] = [false, false];
  infos.forEach((info, i) => {
    if (!number(info, "AOIScanned")) return;
    const area = {
      startColumn: number(origins[i], "OriginX") / tileWidth, startRow: number(origins[i], "OriginY") / tileHeight,
      across: number(info, "NumCols"), down: number(info, "NumRows"), x: Math.trunc(number(info, "Pos-X")), y: Math.trunc(number(info, "Pos-Y")),
    };
    areas.push(area);
    for (const joint of info.querySelectorAll("TileJointInfo")) {
      const [x, y, confidence] = [-number(joint, "OverlapX"), -number(joint, "OverlapY"), number(joint, "Confidence")];
      overlapping ||= x !== 0 || y !== 0;
      unknown ||= !["RIGHT", "UP"].includes(joint.getAttribute("Direction"));
      if (joint.getAttribute("Direction") === "UP") { totals.y += confidence * y; totals.yWeight += confidence; }
      else { totals.x += confidence * x; totals.xWeight += confidence; }
    }
  });
  // nothing to join: a single area of abutting tiles reads as stored, as do DP 200 slides, whose joints run LEFT and are stitched already
  if (unknown || !overlapping && areas.length === 1) return null;
  const advanceX = tileWidth + (totals.xWeight ? totals.x / totals.xWeight : 0);
  const advanceY = tileHeight + (totals.yWeight ? totals.y / totals.yWeight : 0);
  // Pos-Y is from the area's bottom to below every area
  const heights = areas.map(area => Math.trunc((area.down - 1) * advanceY + tileHeight));
  const top = Math.max(...areas.map((area, i) => area.y + heights[i]));
  areas.forEach((area, i) => area.y = top - area.y - heights[i]);
  return {areas, advanceX, advanceY, tileWidth, tileHeight};
}
export function stitchedLevel(image, downsample, {areas, advanceX, advanceY, tileWidth, tileHeight}) {
  const [subWidth, subHeight] = [tileWidth / downsample, tileHeight / downsample];
  const place = (area, column, row) => [(area.x + (column - area.startColumn) * advanceX) / downsample, (area.y + (row - area.startRow) * advanceY) / downsample];
  let [width, height] = [0, 0];
  for (const area of areas) {
    const [x, y] = place(area, area.startColumn + area.across - 1, area.startRow + area.down - 1);
    [width, height] = [Math.max(width, Math.ceil(x + subWidth)), Math.max(height, Math.ceil(y + subHeight))];
  }
  return {
    getWidth: () => width, getHeight: () => height,
    async read(left, top, right, bottom) {
      const canvas = new OffscreenCanvas(right - left, bottom - top), context = canvas.getContext("2d");
      context.fillStyle = "white";
      context.fillRect(0, 0, right - left, bottom - top);
      context.imageSmoothingQuality = "high";
      const pieces = [];
      for (const area of areas) {
        const columns = [Math.floor((left * downsample - area.x) / advanceX) - 1, Math.ceil((right * downsample - area.x) / advanceX) + 1].map(c => Math.min(area.across, Math.max(0, c)) + area.startColumn);
        const rows = [Math.floor((top * downsample - area.y) / advanceY) - 1, Math.ceil((bottom * downsample - area.y) / advanceY) + 1].map(r => Math.min(area.down, Math.max(0, r)) + area.startRow);
        for (let row = rows[0]; row < rows[1]; row++)
          for (let column = columns[0]; column < columns[1]; column++) {
            const [x, y] = place(area, column, row);
            if (x >= right || y >= bottom || x + subWidth <= left || y + subHeight <= top) continue;
            // the camera tile's part of a stored tile
            const [sx, sy] = [Math.floor(column / downsample) * tileWidth + column % downsample * subWidth, Math.floor(row / downsample) * tileHeight + row % downsample * subHeight];
            const [sx1, sy1] = [Math.min(image.getWidth(), Math.ceil(sx + subWidth)), Math.min(image.getHeight(), Math.ceil(sy + subHeight))];
            if (sx1 <= sx || sy1 <= sy) continue;
            pieces.push(tiffBitmap(image, Math.floor(sx), Math.floor(sy), sx1, sy1).then(bitmap => ({bitmap, x: x - left, y: y - top})));
          }
      }
      for (const {bitmap, x, y} of await Promise.all(pieces)) {  // in scan order, so later tiles cover the overlaps of earlier ones
        context.drawImage(bitmap, x, y);
        bitmap.close();
      }
      return canvas.transferToImageBitmap();
    },
  };
}
