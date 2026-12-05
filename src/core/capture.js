import {remembered, remember} from "./dom.js";
import {turnedBox} from "./geometry.js";
import {drawCaption} from "./draw.js";

// the last capture's shape, size (slide px), scale bar corner, format and resolution, for the next
export const captureSettings = {shape: "free", portrait: false, size: null, corner: "bottom-left", format: "png", resolution: 1, ...remembered("capture-settings")};

// a capture is saved as it looks on screen: turned and mirrored as the view is, at the chosen resolution or lower if the browser cannot hold it
const MAX_IMAGE_PIXELS = navigator.maxTouchPoints > 1 ? 16e6 : 100e6;  // what the browser's canvas holds (iPad Safari: 4096²)
const MAX_IMAGE_SIDE = 16384;
export const IMAGE_PIECE = 2048;  // image px per side of the pieces the slide is read in
export function imageDownsample({width, height}) {
  let downsample = captureSettings.resolution;
  while (width * height / downsample ** 2 > MAX_IMAGE_PIXELS || Math.max(width, height) / downsample > MAX_IMAGE_SIDE) downsample *= 2;
  return downsample;
}

// the part of `slide` inside `ring` (slide px), turned as `turn` says. `screenScale` (screen px per slide px) sets the overlays'
// line widths, as on screen; `overlays` draw them as (context, toImagePx, size, downsample), `size` being output px per screen px
export async function renderCapture(slide, ring, turn, screenScale, caption, overlays, onProgress) {
  const box = turnedBox(ring, turn), downsample = imageDownsample(box);
  const canvas = new OffscreenCanvas(Math.max(1, Math.ceil(box.width / downsample)), Math.max(1, Math.ceil(box.height / downsample)));
  const context = canvas.getContext("2d");
  const toImagePx = new DOMMatrix().scaleSelf(1 / downsample).translateSelf(-box.left, -box.top).multiplySelf(turn);
  context.setTransform(toImagePx);
  const outline = new Path2D();
  outline.moveTo(...ring[0]);
  for (const point of ring) outline.lineTo(...point);
  outline.closePath();
  context.save();
  context.clip(outline);
  context.imageSmoothingQuality = "high";
  if (slide.background) {
    context.fillStyle = slide.background;
    context.fillRect(0, 0, slide.width, slide.height);
  }

  // the ring's slide px box, read in pieces, each overlapping the next by a few px so no seams show once turned
  const xs = ring.map(([x]) => x), ys = ring.map(([, y]) => y);
  const [x0, y0] = [Math.max(0, Math.floor(Math.min(...xs))), Math.max(0, Math.floor(Math.min(...ys)))];
  const [x1, y1] = [Math.min(slide.width, Math.ceil(Math.max(...xs))), Math.min(slide.height, Math.ceil(Math.max(...ys)))];
  const [step, overlap] = [IMAGE_PIECE * downsample, 2 * downsample];
  const pieces = [];
  for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) pieces.push([x, y]);
  // each piece is read upright on whole px first, as the screen's tiles are, so the camera images of an MRXS slide
  // meet without the background showing between them along their antialiased edges once turned or shifted
  const scratch = new OffscreenCanvas(IMAGE_PIECE + 2 * overlap / downsample, IMAGE_PIECE + 2 * overlap / downsample).getContext("2d");
  scratch.imageSmoothingQuality = "high";
  for (const [i, [x, y]] of pieces.entries()) {
    const [left, top] = [Math.max(0, x - overlap), Math.max(0, y - overlap)];
    const [right, bottom] = [Math.min(slide.width, x + step + overlap), Math.min(slide.height, y + step + overlap)];
    const [width, height] = [Math.ceil((right - left) / downsample), Math.ceil((bottom - top) / downsample)];
    scratch.clearRect(0, 0, scratch.canvas.width, scratch.canvas.height);
    if (slide.background) {
      scratch.fillStyle = slide.background;
      scratch.fillRect(0, 0, width, height);
    }
    await slide.drawRegion(scratch, left, top, left + width * downsample, top + height * downsample, width, height);
    context.setTransform(toImagePx.translate(left, top).scale(downsample));
    context.drawImage(scratch.canvas, 0, 0, width, height, 0, 0, width, height);
    onProgress((i + 1) / pieces.length);
  }

  // the overlays as on screen, but never thinner than at 1 screen px per output px
  const size = Math.max(1, 1 / (screenScale * downsample));
  for (const overlay of overlays) {
    context.setTransform(1, 0, 0, 1, 0, 0);
    overlay(context, toImagePx, size, downsample);
  }
  context.restore();
  drawCaption(context, slide, canvas.width, canvas.height, downsample, caption);
  return canvas;
}

// JPEG has no transparency: what the slide leaves uncovered is white, not black
export function whiteBehind(canvas) {
  const context = canvas.getContext("2d");
  context.setTransform(1, 0, 0, 1, 0, 0);
  Object.assign(context, {globalCompositeOperation: "destination-over", fillStyle: "#fff"});
  context.fillRect(0, 0, canvas.width, canvas.height);
}

// saved where the user picks (Chrome) or as a download; the picker opens first, while the click still allows it, and `render` then
// makes the blob. Whether it was saved: false if the user closed the picker
export const FILE_TYPES = {
  png: {description: "PNG image", accept: {"image/png": [".png"]}},
  jpeg: {description: "JPEG image", accept: {"image/jpeg": [".jpg"]}},
  geojson: {description: "GeoJSON", accept: {"application/geo+json": [".geojson"]}},
};
export async function saveFile(suggestedName, type, render) {
  try {
    const handle = window.showSaveFilePicker ? await showSaveFilePicker({suggestedName, types: [FILE_TYPES[type]]}) : null;
    const blob = await render();
    if (handle) {
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
    } else {
      const link = Object.assign(document.createElement("a"), {href: URL.createObjectURL(blob), download: suggestedName});
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    }
    return true;
  } catch (error) {
    if (error.name === "AbortError") return false;
    throw error;
  }
}
