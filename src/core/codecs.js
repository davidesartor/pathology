import {loadScript} from "./dom.js";

// decoders geotiff.js lacks or gets wrong, for TIFF tiles and for the other readers; the WebAssembly ones load when first needed

// geotiff.js's LZW decoder has a 4093-entry table, but TIFF LZW codes reach 4094 and it then loops forever.
// Each code's string is a run already written to the output, so it is copied from there rather than walked back through a prefix chain
export function decodeLZW(buffer) {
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
export const lzwWorkers = (() => {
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
export let lzwJobs = 0;
export class LZWDecoder extends GeoTIFF.BaseDecoder {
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
export let jpeg2000 = null;
// a codestream's samples, interleaved, with its size
export async function decodeJPEG2000(codestream) {
  jpeg2000 ??= fetch("https://cdn.jsdelivr.net/npm/@cornerstonejs/codec-openjpeg@1.3.6/dist/openjpegwasm_decode.wasm", {integrity: "sha384-vnERhjKq0JjqCuNAa/LFmVQcF6vG6mYNF49WJQCnRMAV/t9yMtqThwjxHTJ6uE4D"})
    .then(response => response.arrayBuffer())
    .then(wasmBinary => OpenJPEGWASM({wasmBinary, print: () => {}, printErr: () => {}}))
    .then(codec => new codec.J2KDecoder());
  const decoder = await jpeg2000;
  decoder.getEncodedBuffer(codestream.length).set(codestream);
  decoder.decode();
  const {width, height, componentCount: samples} = decoder.getFrameInfo();
  return {pixels: decoder.getDecodedBuffer().slice(), width, height, samples};
}
export class JPEG2000Decoder extends GeoTIFF.BaseDecoder {
  async decodeBlock(buffer) { return (await decodeJPEG2000(new Uint8Array(buffer))).pixels.buffer; }
}
for (const compression of [33003, 33005, 34712]) GeoTIFF.addDecoder(compression, async () => JPEG2000Decoder);

// JPEG XR (Zeiss CZI tiles, TIFFs) and JPEG XL (TIFFs) decode in WebAssembly, each loaded when first needed; both come back as RGBA
export const JPEGXR_SCRIPT = "https://cdn.jsdelivr.net/npm/jpegxr@0.3.0/wasm/jpegxr.js";
export const JPEGXL_ROOT = "https://cdn.jsdelivr.net/npm/@jsquash/jxl@1.3.0/";
export let jpegxrCodec = null;
export let jpegxlCodec = null;
export async function decodeJPEGXR(bytes) {
  jpegxrCodec ??= loadScript(JPEGXR_SCRIPT, "sha384-tEySVMa34aM1JEsRir0z919nV/De5kp0PSwWen/++CUvqpPDzdejwfz73CFHqWOR").then(() => window.jpegxr());
  const {width, height, pixelInfo: {channels, bitDepth, bitsPerPixel, bgr}, bytes: pixels} = (await jpegxrCodec).decode(bytes);
  // 8 or 16 bits a sample (16 kept to its high byte), gray or colour, perhaps padded to 4 samples a px
  const sampleBytes = bitDepth === "16" ? 2 : bitDepth === "8" ? 1 : 0;
  if (!sampleBytes) throw new Error(`JPEG XR ${bitDepth}-bit samples are not supported`);
  const pxBytes = bitsPerPixel / 8, high = sampleBytes - 1, rgba = new Uint8ClampedArray(width * height * 4);
  const [r, b] = bgr ? [2, 0] : [0, 2];
  for (let i = 0, at = 0; i < rgba.length; i += 4, at += pxBytes) {
    if (channels < 3) rgba[i] = rgba[i + 1] = rgba[i + 2] = pixels[at + high];
    else [rgba[i], rgba[i + 1], rgba[i + 2]] = [pixels[at + r * sampleBytes + high], pixels[at + sampleBytes + high], pixels[at + b * sampleBytes + high]];
    rgba[i + 3] = 255;
  }
  return new ImageData(rgba, width, height);
}
export async function decodeJPEGXL(bytes) {
  jpegxlCodec ??= Promise.all([
    import(`${JPEGXL_ROOT}decode.js`),
    fetch(`${JPEGXL_ROOT}codec/dec/jxl_dec.wasm`, {integrity: "sha384-nJrefhoZ7HToq7VA6kbP3TG/g8+eD4UjhgDkyl0D6a6JtkP/2kj3MlygJWP6k/Ex"}).then(response => response.arrayBuffer()).then(WebAssembly.compile),
  ]).then(async ([codec, wasm]) => (await codec.init(wasm), codec.default));
  return (await jpegxlCodec)(bytes.slice().buffer);
}
// as TIFF tile decoders: the RGBA cut to the directory's samples per px
export const rgbaSamples = ({data}, samples) => {
  if (samples === 4) return data.buffer;
  const out = new Uint8Array(data.length / 4 * samples);
  for (let i = 0, j = 0; i < data.length; i += 4, j += samples) for (let s = 0; s < samples; s++) out[j + s] = data[i + s];
  return out.buffer;
};
export class JPEGXRDecoder extends GeoTIFF.BaseDecoder {
  async decodeBlock(buffer) { return rgbaSamples(await decodeJPEGXR(new Uint8Array(buffer)), this.parameters?.samplesPerPixel ?? 3); }
}
export class JPEGXLDecoder extends GeoTIFF.BaseDecoder {
  async decodeBlock(buffer) { return rgbaSamples(await decodeJPEGXL(new Uint8Array(buffer)), this.parameters?.samplesPerPixel ?? 3); }
}
GeoTIFF.addDecoder(34934, async () => JPEGXRDecoder);
for (const compression of [50002, 52546]) GeoTIFF.addDecoder(compression, async () => JPEGXLDecoder);
