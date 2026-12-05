import {TIFF_COMPRESSIONS, metadataRows} from "./metadata.js";
import {imageBlob, pyramidSource, readLevel, regionReader, tiffText} from "./pyramid.js";
import {vendorTIFF} from "./tiff-vendors.js";

// a TIFF on this computer, read in place: each screen tile is decoded from the finest stored level no finer than it needs.
// Reduced levels come from OME-TIFF SubIFDs or from further images of the same shape; without them, zoomed-out views are slow

export async function openTIFF(file) {
  const tiff = await GeoTIFF.fromBlob(file);
  tiff.parser.eager = true;  // geotiff.js's lazy reads garble BigTIFF offset arrays
  const full = await tiff.getImage(0);
  let [width, height] = [full.getWidth(), full.getHeight()];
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
  const vendor = await vendorTIFF(images);
  if (vendor) [width, height] = [vendor.levels[0].image.getWidth(), vendor.levels[0].image.getHeight()];
  const levels = vendor?.levels ?? images
    .filter(image => Math.abs(image.getHeight() - height * image.getWidth() / width) < 2)  // not label or macro images, whose shape is only close
    .map(image => ({image, downsample: width / image.getWidth()}))
    .sort((a, b) => a.downsample - b.downsample);

  const {source, drawRegion} = pyramidSource(width, height, levels, readLevel);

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
  // the label, macro and thumbnail photos an Aperio SVS keeps as further directories, named as OpenSlide names them
  const associated = vendor?.associated ?? [];
  if (aperio) for (const [i, image] of images.entries()) {
    const name = i === 1 && !image.isTiled ? "thumbnail" : tiffText(image, "ImageDescription").match(/\n(label|macro) /)?.[1];
    if (name) associated.push([name, await imageBlob(image)]);
  }
  if (vendor) {
    const stored = images.find(image => image.isTiled) ?? full;
    const metadata = metadataRows({
      ...vendor, format: [vendor.format, TIFF_COMPRESSIONS[stored.fileDirectory.getValue("Compression")]].filter(Boolean).join(", "),
      width, height, levels: levels.length, bytes: file.size,
    });
    return {width, height, mpp: vendor.mpp, metadata, associated, drawRegion, source, inferenceMpp: vendor.mpp, image: levels[0].image.read ? regionReader(drawRegion) : levels[0].image};
  }
  const metadata = metadataRows({
    format: [aperio ? "Aperio SVS" : ome ? "OME-TIFF" : "TIFF", TIFF_COMPRESSIONS[directory.getValue("Compression")]].filter(Boolean).join(", "),
    width, height, mpp: aperioMpp ?? mpp, levels: levels.length, bytes: file.size,
    objective: aperio?.AppMag ?? omeValue("Objective", "NominalMagnification"),
    scanner: aperio?.["ScanScope ID"] ? `Aperio ScanScope ${aperio["ScanScope ID"]}` : [tag("Make"), tag("Model")].filter(Boolean).join(" ") || [omeValue("Microscope", "Manufacturer"), omeValue("Microscope", "Model")].filter(Boolean).join(" "),
    scanned: aperio?.Date ? `${aperio.Date} ${aperio.Time ?? ""}`.trim() : ome?.querySelector("AcquisitionDate")?.textContent ?? tag("DateTime"),
    original: aperio?.Filename ?? omeValue("UUID", "FileName"),
    software: tag("Software") ?? (aperio && description.split(/\r?\n/)[0].trim()),
  });
  return {width, height, mpp: aperioMpp ?? mpp, metadata, associated, inferenceMpp: aperioMpp ?? inferenceMpp, image: full, drawRegion, source};
}
