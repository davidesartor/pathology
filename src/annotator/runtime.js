import {$, loadScript} from "../core/dom.js";
import {panes} from "../core/state.js";

// nucleus detection on this computer: the model's weights come straight from Zenodo, it runs on the GPU through WebGPU,
// and blocks are processed as predict_roi.py does, so results match its output
export const MODELS = JSON.parse($("models").textContent || '{"checkpoints": {}, "graphs": {}}');
export const ORT_URL = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/";
// SRI hashes of the runtime files, so a tampered CDN copy is refused
export const ORT_FILES = {
  script: ["ort.webgpu.min.js", "sha384-6BOUZhMpgaXRZBIj89pTWET0c7xcMe1yHACreuaBy2kUZwLd2tzCmv7MzwZccHYH"],
  mjs: ["ort-wasm-simd-threaded.asyncify.mjs", "sha384-qViEcCGzsR/m8nlQwIsbYh7afN4thuraqFYDQY6huvmoLVoZq/eYawQ1wrv8nnhA"],
  wasm: ["ort-wasm-simd-threaded.asyncify.wasm", "sha384-EPVDLTxuO663dkZO/pcKJF6vOyyfq/5z9FY1oksN0UWFX2ABH4wDDZQHeNoUleWR"],
};
export const BATCH = 8;  // tiles per GPU run, unless the model says otherwise
export const SPAN_GAP = 2 ** 20;  // weights closer than this in the checkpoint are fetched in one request
export const MAX_SPAN = 32 * 2 ** 20;  // bytes per request at most, so large checkpoints download in parallel and in pieces
export const PARALLEL_FETCHES = 4;
export const BLOCK_READ = BLOCK + 2 * CONTEXT;  // slide px per side read for a block

// post-processing and image resampling run in a worker made from the nuclei-lib script, so the page stays responsive
export const worker = new Worker(URL.createObjectURL(new Blob([$("nuclei-lib").textContent, `
onmessage = ({data: {id, task, args}}) => {
  const tasks = {
    resample: ({rgb, width, height, outWidth, outHeight}) => resample(rgb, width, height, outWidth, outHeight),
    nuclei: ({block, model, head}) => JSON.stringify(blockNuclei(block, model, head)),
    half: weights => Uint16Array.from(new Float32Array(weights), halfBits).buffer,
  };
  try {
    const result = tasks[task](args);
    postMessage({id, result}, result.buffer ? [result.buffer] : result instanceof ArrayBuffer ? [result] : []);
  } catch (error) {
    postMessage({id, error: error.message});
  }
};`], {type: "text/javascript"})));
export const workerCalls = new Map();
export let workerCallCount = 0;
worker.onmessage = ({data: {id, result, error}}) => {
  const {resolve, reject} = workerCalls.get(id);
  workerCalls.delete(id);
  error ? reject(new Error(error)) : resolve(result);
};
export const inWorker = (task, args, transfer = []) => new Promise((resolve, reject) => {
  const id = ++workerCallCount;
  workerCalls.set(id, {resolve, reject});
  worker.postMessage({id, task, args}, transfer);
});

// a key-value store in the browser for downloaded weights and finished blocks; absent where the browser refuses it (Safari on local files)
export const database = new Promise(resolve => {
  try {
    const request = indexedDB.open("nuclei", 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("weights"); request.result.createObjectStore("blocks"); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  } catch {
    resolve(null);
  }
});
export async function stored(store, key) {
  const db = await database;
  if (!db) return undefined;
  return new Promise(resolve => {
    const request = db.transaction(store).objectStore(store).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(undefined);
  });
}
export async function store(storeName, key, value) {
  const db = await database;
  if (!db) return;
  await new Promise(resolve => {
    const transaction = db.transaction(storeName, "readwrite");
    transaction.objectStore(storeName).put(value, key);
    transaction.oncomplete = transaction.onerror = transaction.onabort = resolve;
  });
}

// the run using the GPU, {layer, slide, ..., stop}, and those waiting for it, in order
export const jobs = {running: null, queue: []};
// shown in every pane's Detect nuclei card
export const setModelStatus = text => { for (const pane of panes) { pane.part("model-status").hidden = !text; pane.part("model-status").textContent = text; } };
export const megabytes = bytes => `${Math.round(bytes / 1e6)} MB`;

// a byte range of url, retried on failure, including a connection dropped while `read` takes the body
export async function fetchRetrying(url, range, read = response => response) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, {headers: {Range: `bytes=${range[0]}-${range[1] - 1}`}});
      if (response.status !== 206) throw new Error(`the server answered ${response.status}`);
      return await read(response);
    } catch (error) {
      if (attempt === 8 || jobs.running?.stop) throw error;
      await sleep(2000 * attempt);
    }
  }
}

// the weights as export_web.py lays them out, in float32 or else converted to float16 as they arrive (halving the memory large models need):
// fetched as byte ranges of the checkpoint, or streamed out of its zip when compressed
export async function downloadWeights({url, source, copies, weightsBytes}, half, onProgress) {
  const sorted = [...copies].sort((a, b) => a[0] - b[0]);
  if (source.method === 0) {
    const weights = half ? new Uint16Array(weightsBytes / 4) : new Uint8Array(weightsBytes);
    const spans = [];
    for (const [from, to, length] of sorted)
      for (let offset = 0; offset < length; offset += MAX_SPAN) {
        const piece = [from + offset, to + offset, Math.min(MAX_SPAN, length - offset)];
        const span = spans.at(-1);
        if (span && piece[0] - span.end <= SPAN_GAP && piece[0] + piece[2] - span.start <= MAX_SPAN) span.copies.push(piece);
        else spans.push({start: piece[0], copies: [piece]});
        spans.at(-1).end = piece[0] + piece[2];
      }
    const total = spans.reduce((sum, span) => sum + span.end - span.start, 0);
    let done = 0, next = 0;
    const fetchSpans = async () => {
      for (let span; (span = spans[next++]);) {
        const bytes = new Uint8Array(await fetchRetrying(url, [source.start + span.start, source.start + span.end], response => response.arrayBuffer()));
        for (const [from, to, length] of span.copies) {
          const piece = bytes.slice(from - span.start, from - span.start + length);
          if (half) weights.set(new Uint16Array(await inWorker("half", piece.buffer, [piece.buffer])), to / 4);  // to is a float32 byte offset
          else weights.set(piece, to);
        }
        done += span.end - span.start;
        onProgress(done / total, total);
      }
    };
    await Promise.all(Array.from({length: PARALLEL_FETCHES}, fetchSpans));
    return weights.buffer;
  }

  // deflated: stream the whole entry, copying out the ranges that are weights as they pass
  const weights = new Uint8Array(weightsBytes);
  const response = await fetchRetrying(url, [source.start, source.start + source.size]);
  let compressedRead = 0;
  const counted = response.body.pipeThrough(new TransformStream({transform(chunk, controller) {
    compressedRead += chunk.length;
    onProgress(compressedRead / source.size, source.size);
    controller.enqueue(chunk);
  }}));
  const reader = counted.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  let position = 0, copy = 0;
  for (let chunk; !(chunk = await reader.read()).done;) {
    const bytes = chunk.value, end = position + bytes.length;
    while (copy < sorted.length && sorted[copy][0] < end) {
      const [from, to, length] = sorted[copy];
      const start = Math.max(from, position), stop = Math.min(from + length, end);
      if (stop > start) weights.set(bytes.subarray(start - position, stop - position), to + start - from);
      if (from + length > end) break;
      copy++;
    }
    position = end;
    if (jobs.running?.stop) { reader.cancel(); throw new Error("stopped"); }
  }
  return half ? inWorker("half", weights.buffer, [weights.buffer]) : weights.buffer;
}

// a CDN file checked against its SRI hash, as a blob: URL
export async function verifiedURL([name, integrity], type) {
  const response = await fetch(ORT_URL + name, {integrity});
  return URL.createObjectURL(new Blob([await response.arrayBuffer()], {type}));
}

export async function gunzip(base64) {
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

// an onnxruntime session on the GPU (float16 where the GPU supports it), kept for the next run; on a laptop with two GPUs, the discrete one (e.g. NVIDIA)
export let session = null;
export async function modelSession(checkpoint) {
  if (session?.checkpoint === checkpoint) return session;
  const model = MODELS.checkpoints[checkpoint];
  if (!window.ort) {
    setModelStatus("loading the model runtime…");
    await loadScript(ORT_URL + ORT_FILES.script[0], ORT_FILES.script[1]);
    const [mjs, wasm] = await Promise.all([verifiedURL(ORT_FILES.mjs, "text/javascript"), verifiedURL(ORT_FILES.wasm, "application/wasm")]);
    ort.env.wasm.wasmPaths = {mjs, wasm};
  }
  const adapter = await navigator.gpu?.requestAdapter({powerPreference: "high-performance"}).catch(() => null);
  if (adapter && !ort.env.webgpu.adapter) ort.env.webgpu.adapter = adapter;
  const half = !!adapter?.features.has("shader-f16") && !!model.graph16;

  // models sharing a backbone (CellViT++ heads) share its stored weights
  const weightsKey = model.weightsKey ?? checkpoint;
  const key = half ? `${weightsKey}|float16` : weightsKey, size = half ? model.weightsBytes / 2 : model.weightsBytes;
  const saved = await stored("weights", key);
  let weights = saved?.size === size ? await saved.arrayBuffer() : null;
  if (!weights) {
    // float32 weights kept by an earlier version are converted rather than downloaded again
    const float32 = half ? await stored("weights", weightsKey) : null;
    if (float32?.size === model.weightsBytes) weights = await inWorker("half", await float32.arrayBuffer());
    else {
      setModelStatus(`downloading the ${model.label} model…`);
      weights = await downloadWeights(model, half, (fraction, total) => setModelStatus(`downloading the ${model.label} model (once): ${Math.floor(fraction * 100)}% of ${megabytes(total)}`));
    }
    await navigator.storage?.persist?.().catch(() => false);
    await store("weights", key, new Blob([weights]));
  }

  // a CellViT++ head is small and run by the worker in float32
  let head = null;
  if (model.head) {
    const headKey = `${checkpoint}|head`, savedHead = await stored("weights", headKey);
    head = savedHead?.size === model.head.weightsBytes ? await savedHead.arrayBuffer() : null;
    if (!head) {
      setModelStatus(`downloading the ${model.label} classifier…`);
      head = await downloadWeights(model.head, false, (fraction, total) => setModelStatus(`downloading the ${model.label} classifier (once): ${Math.floor(fraction * 100)}% of ${megabytes(total)}`));
      await store("weights", headKey, new Blob([head]));
    }
  }
  setModelStatus("starting the model…");
  await session?.release();
  session = null;
  const created = await ort.InferenceSession.create(await gunzip(MODELS.graphs[half ? model.graph16 : model.graph]), {
    executionProviders: [adapter ? "webgpu" : "wasm"],
    externalData: [{path: "weights.bin", data: new Uint8Array(weights)}],
    graphOptimizationLevel: "all",
  });
  session = Object.assign(created, {checkpoint, gpu: !!adapter, half, gpuVendor: adapter?.info?.vendor, head: head && new Float32Array(head)});
  return session;
}

// level-0 RGB of [x, x + size) x [y, y + size), black outside the slide as OpenSlide reads it
export async function readRegion(fromSlide, x, y, size) {
  const rgb = new Uint8Array(size * size * 3);
  const [left, top, right, bottom] = [Math.max(x, 0), Math.max(y, 0), Math.min(x + size, fromSlide.width), Math.min(y + size, fromSlide.height)];
  if (right <= left || bottom <= top) return rgb;
  const pixels = await fromSlide.image.readRasters({window: [left, top, right, bottom], samples: [0, 1, 2], interleave: true});
  const directory = fromSlide.image.fileDirectory;
  if (directory?.getValue("PhotometricInterpretation") === 6 && directory.getValue("Compression") === 7)  // see fromYCbCr
    for (let i = 0; i < pixels.length; i += 3) {
      const [y, cb, cr] = [pixels[i], pixels[i + 1] - 128, pixels[i + 2] - 128];
      [pixels[i], pixels[i + 1], pixels[i + 2]] = [y + 1.402 * cr, y - 0.344136 * cb - 0.714136 * cr, y + 1.772 * cb].map(v => Math.min(255, Math.max(0, Math.round(v))));
    }
  const rowBytes = (right - left) * 3;
  for (let row = top; row < bottom; row++)
    rgb.set(pixels.subarray((row - top) * rowBytes, (row - top + 1) * rowBytes), ((row - y) * size + left - x) * 3);
  return rgb;
}

// add one view's nucleus-class log-probabilities ([count, classes, plane], probabilities clamped as in inference.predict) to the running sum
export const MIN_PROBABILITY = 2 ** -24;
export function addClassLogProbabilities(logSum, probabilities, count, channels, plane) {
  const nClasses = channels - 4;
  logSum ??= new Float32Array(count * nClasses * plane);
  for (let t = 0; t < count; t++)
    for (let k = 0; k < nClasses; k++) {
      const from = (t * channels + 4 + k) * plane, to = (t * nClasses + k) * plane;
      for (let i = 0; i < plane; i++) logSum[to + i] += Math.log(Math.max(probabilities[from + i], MIN_PROBABILITY));
    }
  return logSum;
}

// view-averaged model outputs of the tiles of an image: float16 background and foreground and each pixel's nucleus class,
// or for CellViT the nucleus mask, HV maps and each pixel's type (and with a CellViT++ head, the float16 encoder tokens);
// only the listed tiles are run, the rest are left as background
export async function predictImage(rgb, width, height, views, tilesToRun, onBatch) {
  const model = MODELS.checkpoints[session.checkpoint], cellvit = model.kind === "cellvit";
  const tile = model.tile ?? TILE, crop = model.crop ?? CROP, batch = model.batch ?? BATCH;
  const channels = 4 + (model.typeChannels ?? model.classes.length + cellvit);  // CellViT: 2 nucleus, 2 HV, background + types; HoVer-NeXt: 3 instance, background + classes
  const n = width * height;
  const maps = cellvit
    ? {nucleus: new Uint8Array(n), horizontal: new Float32Array(n), vertical: new Float32Array(n), pixelClass: new Uint8Array(n)}
    : {background: new Uint16Array(n).fill(halfBits(1)), foreground: new Uint16Array(n), pixelClass: new Uint8Array(n), classLogProbs: new Uint16Array(n * model.classes.length)};
  const inputMaps = [], outputMaps = [];
  for (let view = 0; view < views; view++) [inputMaps[view], outputMaps[view]] = [dihedralMap(tile, view, false), dihedralMap(crop, view, true)];
  for (let first = 0; first < tilesToRun.length; first += batch) {
    if (jobs.running.stop) throw new Error("stopped");
    const indices = tilesToRun.slice(first, first + batch), count = indices.length;
    const tiles = tileBatch(rgb, width, height, indices, tile, crop);
    let sum = null, logSum = null, tokenOutput = null;
    for (let view = 0; view < views; view++) {
      const input = view ? gatherPlanes(tiles, inputMaps[view]) : tiles;
      const outputs = await session.run({[session.inputNames[0]]: new ort.Tensor("float32", input, [count, 3, tile, tile])});
      const probabilities = outputs[session.outputNames[0]].data;
      tokenOutput = outputs[session.outputNames[1]];  // CellViT++ heads only, which run one view
      const aligned = view ? gatherPlanes(probabilities, outputMaps[view]) : probabilities;
      if (!sum) sum = Float32Array.from(aligned);
      else for (let i = 0; i < sum.length; i++) sum[i] += aligned[i];
      if (!cellvit) logSum = addClassLogProbabilities(logSum, aligned, count, channels, crop * crop);
    }
    if (views > 1) for (let i = 0; i < sum.length; i++) sum[i] /= views;
    if (views > 1 && logSum) for (let i = 0; i < logSum.length; i++) logSum[i] /= views;
    if (cellvit) stitchHV(sum, indices, channels, width, height, maps, crop);
    else stitchBatch(sum, logSum, indices, channels, width, height, maps);
    if (model.head) {
      const {data, dims: [, dim]} = tokenOutput;
      maps.tokens ??= new Uint16Array(Math.ceil(height / PATCH) * Math.ceil(width / PATCH) * dim);
      stitchTokens(data, indices, dim, width, height, maps.tokens, crop);
    }
    onBatch(count, indices[count - 1] + 1, maps);
  }
  return maps;
}
