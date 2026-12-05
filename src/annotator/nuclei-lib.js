// nuclei detection helpers shared by the page and its worker: ports of inference.py and predict_roi.py with scipy / scikit-image semantics
const TILE = 256;
const CROP = 248;  // centre of each tile kept when stitching
const BLOCK = 2048;  // slide px per side of the square blocks a region is processed in
const CONTEXT = 64;  // slide px read around each block so tiles and nuclei at its edge see real tissue
const PATCH = 16;  // CellViT encoder token side, px

// probabilities are kept as float16 bits, as predict_roi.py hands them to post-processing, which then runs in float32
const HALF = new Float32Array(65536);
for (let h = 0; h < 65536; h++) {
  const exponent = (h >> 10) & 31, mantissa = h & 1023, sign = h >> 15 ? -1 : 1;
  HALF[h] = sign * (exponent === 0 ? mantissa * 2 ** -24 : exponent === 31 ? (mantissa ? NaN : Infinity) : (1 + mantissa / 1024) * 2 ** (exponent - 15));
}
const floatView = new Float32Array(1), bitsView = new Uint32Array(floatView.buffer);
function halfBits(value) {  // round to nearest even
  floatView[0] = value;
  const bits = bitsView[0], sign = (bits >>> 16) & 0x8000, exponent = ((bits >>> 23) & 255) - 112;
  let mantissa = bits & 0x7fffff;
  if (exponent >= 31) return sign | 0x7c00;
  if (exponent <= 0) {
    if (exponent < -10) return sign;
    mantissa |= 0x800000;
    const shift = 14 - exponent, rest = mantissa & ((1 << shift) - 1), halfway = 1 << (shift - 1);
    let half = mantissa >>> shift;
    if (rest > halfway || (rest === halfway && half & 1)) half++;
    return sign | half;
  }
  let half = (exponent << 10) | (mantissa >>> 13);
  const rest = mantissa & 0x1fff;
  if (rest > 0x1000 || (rest === 0x1000 && half & 1)) half++;
  return sign | half;
}

const roundHalfEven = value => { const floor = Math.floor(value), diff = value - floor; return diff > 0.5 || (diff === 0.5 && floor % 2) ? floor + 1 : floor; };

// PIL's Image.resize(BICUBIC) of an interleaved RGB image: separable fixed-point passes, horizontal then vertical
function resampleCoefficients(inSize, outSize) {
  const cubic = x => { x = Math.abs(x); return x < 1 ? (1.5 * x - 2.5) * x * x + 1 : x < 2 ? (((x - 5) * x + 8) * x - 4) * -0.5 : 0; };
  const scale = inSize / outSize, filterScale = Math.max(scale, 1), support = 2 * filterScale, size = Math.ceil(support) * 2 + 1;
  const bounds = new Int32Array(outSize * 2), weights = new Float64Array(outSize * size);
  for (let out = 0; out < outSize; out++) {
    const center = (out + 0.5) * scale;
    const first = Math.max(Math.trunc(center - support + 0.5), 0), count = Math.min(Math.trunc(center + support + 0.5), inSize) - first;
    let total = 0;
    for (let i = 0; i < count; i++) total += weights[out * size + i] = cubic((i + first - center + 0.5) / filterScale);
    for (let i = 0; i < count; i++) {
      const weight = total !== 0 ? weights[out * size + i] / total : weights[out * size + i];
      weights[out * size + i] = Math.trunc(weight < 0 ? -0.5 + weight * 2 ** 22 : 0.5 + weight * 2 ** 22);
    }
    [bounds[out * 2], bounds[out * 2 + 1]] = [first, count];
  }
  return {bounds, weights, size};
}
const clip8 = sum => sum >= 2 ** 30 ? 255 : sum <= 0 ? 0 : Math.floor(sum / 2 ** 22);
function resample(rgb, width, height, outWidth, outHeight) {
  const across = resampleCoefficients(width, outWidth), down = resampleCoefficients(height, outHeight);
  const wide = new Uint8Array(outWidth * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < outWidth; x++) {
      const first = across.bounds[x * 2], count = across.bounds[x * 2 + 1], k = x * across.size;
      for (let channel = 0; channel < 3; channel++) {
        let sum = 2 ** 21;
        for (let i = 0; i < count; i++) sum += rgb[((y * width) + first + i) * 3 + channel] * across.weights[k + i];
        wide[(y * outWidth + x) * 3 + channel] = clip8(sum);
      }
    }
  const out = new Uint8Array(outWidth * outHeight * 3);
  for (let y = 0; y < outHeight; y++) {
    const first = down.bounds[y * 2], count = down.bounds[y * 2 + 1], k = y * down.size;
    for (let x = 0; x < outWidth * 3; x++) {
      let sum = 2 ** 21;
      for (let i = 0; i < count; i++) sum += wide[(first + i) * outWidth * 3 + x] * down.weights[k + i];
      out[y * outWidth * 3 + x] = clip8(sum);
    }
  }
  return out;
}

// gather map (out[p] = in[map[p]]) of dihedral view 0-7 of a size x size plane, as inference.dihedral: optional mirror, then quarter turns; or its inverse
function dihedralMap(size, view, inverse) {
  const mirror = view >= 4, turns = view % 4;
  const flip = map => map.map((_, p) => map[p - (p % size) + size - 1 - (p % size)]);
  const turn = map => map.map((_, p) => map[(p % size) * size + size - 1 - ((p / size) | 0)]);
  const rotate = (map, quarters) => { for (let i = 0; i < ((quarters % 4) + 4) % 4; i++) map = turn(map); return map; };
  let map = Int32Array.from({length: size * size}, (_, p) => p);
  if (inverse) map = rotate(map, -turns);
  if (mirror) map = flip(map);
  if (!inverse) map = rotate(map, turns);
  return map;
}
const gatherPlanes = (planes, map) => planes.map((_, i) => planes[i - (i % map.length) + map[i % map.length]]);

// index i of a length-n axis mirrored at its ends without repeating the edge (numpy "reflect", OpenCV's default border)
const reflect = (i, n) => { if (n === 1) return 0; const period = 2 * (n - 1); i %= period; if (i < 0) i += period; return i < n ? i : period - i; };

// NCHW tiles (by index) of the reflect-padded image, in [0, 1], numbered in raster order over a grid of crop-strided tiles
function tileBatch(rgb, width, height, indices, tile = TILE, crop = CROP) {
  const margin = (tile - crop) / 2, cols = Math.ceil(width / crop), plane = tile * tile;
  const tiles = new Float32Array(indices.length * 3 * plane);
  for (let t = 0; t < indices.length; t++) {
    const row = (indices[t] / cols) | 0, col = indices[t] % cols;
    const columns = Int32Array.from({length: tile}, (_, x) => reflect(col * crop - margin + x, width));
    for (let y = 0; y < tile; y++) {
      const sourceRow = reflect(row * crop - margin + y, height) * width;
      for (let x = 0; x < tile; x++) {
        const source = (sourceRow + columns[x]) * 3, target = t * 3 * plane + y * tile + x;
        for (let channel = 0; channel < 3; channel++) tiles[target + channel * plane] = rgb[source + channel] / 255;
      }
    }
  }
  return tiles;
}

// write a batch of view-averaged tile centres (instance then class probabilities, and nucleus-class log-probabilities) into the block's
// float16 background, foreground and nucleus-class log-probabilities (pixel-major) and each pixel's nucleus class
function stitchBatch(probabilities, logProbabilities, indices, channels, width, height, maps) {
  const cols = Math.ceil(width / CROP), plane = CROP * CROP, nClasses = channels - 4;
  for (let t = 0; t < indices.length; t++) {
    const row = (indices[t] / cols) | 0, col = indices[t] % cols;
    for (let y = 0; y < CROP && row * CROP + y < height; y++)
      for (let x = 0; x < CROP && col * CROP + x < width; x++) {
        const p = t * channels * plane + y * CROP + x, q = (row * CROP + y) * width + col * CROP + x;
        maps.background[q] = halfBits(probabilities[p]);
        maps.foreground[q] = halfBits(probabilities[p + plane]);
        // argmax over the nucleus classes (class channel 0 is background), first max wins
        let best = 0, bestValue = -1;
        for (let k = 0; k < nClasses; k++) {
          const value = HALF[halfBits(probabilities[p + (4 + k) * plane])];
          maps.classLogProbs[q * nClasses + k] = halfBits(logProbabilities[(t * nClasses + k) * plane + y * CROP + x]);
          if (value > bestValue) [best, bestValue] = [k, value];
        }
        maps.pixelClass[q] = best;
      }
  }
}

// write a batch of CellViT tile centres (nucleus logits, HV maps, type logits) into the block's nucleus mask, HV maps and each pixel's type, as cellvit/inference.predict
function stitchHV(logits, indices, channels, width, height, maps, crop) {
  const cols = Math.ceil(width / crop), plane = crop * crop;
  for (let t = 0; t < indices.length; t++) {
    const row = (indices[t] / cols) | 0, col = indices[t] % cols;
    for (let y = 0; y < crop && row * crop + y < height; y++)
      for (let x = 0; x < crop && col * crop + x < width; x++) {
        const p = t * channels * plane + y * crop + x, q = (row * crop + y) * width + col * crop + x;
        maps.nucleus[q] = logits[p + plane] > logits[p];
        maps.horizontal[q] = logits[p + 2 * plane];
        maps.vertical[q] = logits[p + 3 * plane];
        // argmax over the type channels (0 is background), first max wins
        let best = 0;
        for (let k = 1; k < channels - 4; k++) if (logits[p + (4 + k) * plane] > logits[p + (4 + best) * plane]) best = k;
        maps.pixelClass[q] = best;
      }
  }
}

// write a batch of CellViT tile-centre encoder tokens ([count, dim, crop / PATCH, crop / PATCH]) into the block's float16 token map (token-major), as cellvit/inference.predict
function stitchTokens(tokens, indices, dim, width, height, tokenMap, crop) {
  const cols = Math.ceil(width / crop), side = crop / PATCH, plane = side * side;
  const tokenRows = Math.ceil(height / PATCH), tokenCols = Math.ceil(width / PATCH);
  for (let t = 0; t < indices.length; t++) {
    const row = (indices[t] / cols) | 0, col = indices[t] % cols;
    for (let y = 0; y < side && row * side + y < tokenRows; y++)
      for (let x = 0; x < side && col * side + x < tokenCols; x++) {
        const p = t * dim * plane + y * side + x, q = ((row * side + y) * tokenCols + col * side + x) * dim;
        for (let c = 0; c < dim; c++) tokenMap[q + c] = halfBits(tokens[p + c * plane]);
      }
  }
}

// CellViT++ head logits of a nucleus, as classifier.cell_tokens then LinearClassifier: the mean token over its box widened to whole tokens, fc1, ReLU, fc2;
// head holds fc1.weight, fc1.bias, fc2.weight, fc2.bias (float32), tokens start at token row tokenRow0 of the block
function headLogits(head, hidden, nClasses, tokens, tokenCols, tokenRow0, [row0, col0, row1, col1]) {
  const dim = (head.length - nClasses - hidden * (nClasses + 1)) / hidden;
  const [r0, r1] = [Math.floor(row0 / PATCH) - tokenRow0, Math.ceil(row1 / PATCH) - tokenRow0], [c0, c1] = [Math.floor(col0 / PATCH), Math.ceil(col1 / PATCH)];
  const mean = new Float64Array(dim);
  for (let r = r0; r < r1; r++)
    for (let c = c0; c < c1; c++) for (let k = 0, q = (r * tokenCols + c) * dim; k < dim; k++) mean[k] += HALF[tokens[q + k]];
  for (let k = 0; k < dim; k++) mean[k] /= (r1 - r0) * (c1 - c0);
  const hiddenValues = new Float64Array(hidden), bias1 = hidden * dim, weights2 = bias1 + hidden, bias2 = weights2 + nClasses * hidden;
  for (let j = 0; j < hidden; j++) {
    let sum = head[bias1 + j];
    for (let k = 0, w = j * dim; k < dim; k++) sum += head[w + k] * mean[k];
    hiddenValues[j] = Math.max(sum, 0);
  }
  return Array.from({length: nClasses}, (_, i) => {
    let sum = head[bias2 + i];
    for (let j = 0, w = weights2 + i * hidden; j < hidden; j++) sum += head[w + j] * hiddenValues[j];
    return sum;
  });
}

// 8- (or 4-) connected components of mask (a width x height window), numbered in raster order of their first pixel as scipy.ndimage.label does
let stack = new Int32Array(1 << 16);
function labelComponents(mask, width, height, labels, connectivity = 8) {
  let count = 0;
  for (let start = 0; start < width * height; start++) {
    if (!mask[start] || labels[start]) continue;
    labels[start] = ++count;
    let top = 0;
    stack[top++] = start;
    while (top) {
      const p = stack[--top], row = (p / width) | 0, col = p - row * width;
      for (let r = Math.max(row - 1, 0); r <= Math.min(row + 1, height - 1); r++)
        for (let c = Math.max(col - 1, 0); c <= Math.min(col + 1, width - 1); c++) {
          const q = r * width + c;
          if (!mask[q] || labels[q] || (connectivity === 4 && r !== row && c !== col)) continue;
          labels[q] = count;
          if (top === stack.length) { const grown = new Int32Array(stack.length * 2); grown.set(stack); stack = grown; }
          stack[top++] = q;
        }
    }
  }
  return count;
}

// [row0, col0, row1, col1) of each label 1..max, as scipy.ndimage.find_objects; rows of -1 for missing labels
function boundingBoxes(labels, width, height) {
  let max = 0;
  for (let p = 0; p < labels.length; p++) if (labels[p] > max) max = labels[p];
  const boxes = new Int32Array((max + 1) * 4).fill(-1);
  for (let row = 0, p = 0; row < height; row++)
    for (let col = 0; col < width; col++, p++) {
      const id = labels[p];
      if (!id) continue;
      const b = id * 4;
      if (boxes[b] < 0) [boxes[b], boxes[b + 1], boxes[b + 2], boxes[b + 3]] = [row, col, row + 1, col + 1];
      else {
        if (col < boxes[b + 1]) boxes[b + 1] = col;
        boxes[b + 2] = row + 1;
        if (col + 1 > boxes[b + 3]) boxes[b + 3] = col + 1;
      }
    }
  return {boxes, max};
}

// skimage.segmentation.watershed(cost, markers, mask=mask, connectivity=2, or 1 with 4 neighbours): a min-heap on (cost, age), labelling at push time
function watershed(costOf, labels, mask, width, height, neighbours = 8) {
  let capacity = 1 << 16, items = 0;
  let values = new Float64Array(capacity), ages = new Float64Array(capacity), indices = new Int32Array(capacity);
  const smaller = (a, b) => values[a] !== values[b] ? values[a] < values[b] : ages[a] < ages[b];
  const swap = (a, b) => {
    [values[a], values[b]] = [values[b], values[a]];
    [ages[a], ages[b]] = [ages[b], ages[a]];
    [indices[a], indices[b]] = [indices[b], indices[a]];
  };
  const push = (value, age, index) => {
    if (items === capacity) {
      capacity *= 2;
      const [v, a, i] = [new Float64Array(capacity), new Float64Array(capacity), new Int32Array(capacity)];
      v.set(values); a.set(ages); i.set(indices);
      [values, ages, indices] = [v, a, i];
    }
    let child = items++;
    [values[child], ages[child], indices[child]] = [value, age, index];
    while (child > 0) {
      const parent = ((child + 1) >> 1) - 1;
      if (!smaller(child, parent)) break;
      swap(parent, child);
      child = parent;
    }
  };
  const pop = () => {
    const popped = [values[0], indices[0]];
    if (--items === 0) return popped;
    swap(0, items);
    let i = 0, smallest = 0;
    for (;;) {
      const left = i * 2 + 1, right = left + 1;
      if (left >= items) break;
      if (smaller(left, i)) smallest = left;
      if (right < items && smaller(right, smallest)) smallest = right;
      if (smallest === i) break;
      swap(i, smallest);
      i = smallest;
    }
    return popped;
  };

  for (let p = 0; p < labels.length; p++) {
    if (labels[p] && !mask[p]) labels[p] = 0;  // markers outside the mask are dropped
    if (labels[p]) push(costOf(p), 0, p);
  }
  const offsets = [[-1, 0], [0, -1], [0, 1], [1, 0], [-1, -1], [-1, 1], [1, -1], [1, 1]].slice(0, neighbours);  // skimage's order, nearest first
  let age = 1;
  while (items) {
    const [value, p] = pop(), row = (p / width) | 0, col = p - row * width;
    for (const [dr, dc] of offsets) {
      const r = row + dr, c = col + dc;
      if (r < 0 || r >= height || c < 0 || c >= width) continue;
      const q = r * width + c;
      if (!mask[q] || labels[q]) continue;
      labels[q] = labels[p];
      push(Math.max(costOf(q), value), ++age, q);
    }
  }
}

// the window [row0, row1) x [col0, col1) of image as its own array
function crop(image, width, row0, col0, row1, col1, Type = Int32Array) {
  const out = new Type((row1 - row0) * (col1 - col0));
  for (let r = row0, i = 0; r < row1; r++) for (let c = col0; c < col1; c++, i++) out[i] = image[r * width + c];
  return out;
}

// absorb into each instance the 8-connected outside regions of its box (padded by 8) smaller than maxHoleArea
function fillSmallHoles(labels, width, height, maxHoleArea) {
  const filled = new Int32Array(labels.length);
  const {boxes, max} = boundingBoxes(labels, width, height);
  for (let id = 1; id <= max; id++) {
    if (boxes[id * 4] < 0) continue;
    const row0 = Math.max(boxes[id * 4] - 8, 0), col0 = Math.max(boxes[id * 4 + 1] - 8, 0);
    const row1 = Math.min(boxes[id * 4 + 2] + 8, height), col1 = Math.min(boxes[id * 4 + 3] + 8, width);
    const boxWidth = col1 - col0, boxHeight = row1 - row0;
    const box = crop(labels, width, row0, col0, row1, col1);
    const outsideMask = box.map(label => label !== id);
    const outside = new Int32Array(box.length), count = labelComponents(outsideMask, boxWidth, boxHeight, outside);
    const area = new Int32Array(count + 1);
    for (const label of outside) area[label]++;
    for (let r = 0, i = 0; r < boxHeight; r++)
      for (let c = 0; c < boxWidth; c++, i++)
        if (outside[i] === 0 || area[outside[i]] < maxHoleArea) filled[(row0 + r) * width + col0 + c] = id;
  }
  return filled;
}

// relabel so each 8-connected piece of an instance is its own instance, with consecutive ids
function splitComponents(labels, width, height) {
  const split = new Int32Array(labels.length);
  const {boxes, max} = boundingBoxes(labels, width, height);
  let total = 0;
  for (let id = 1; id <= max; id++) {
    if (boxes[id * 4] < 0) continue;
    const [row0, col0, row1, col1] = boxes.subarray(id * 4, id * 4 + 4);
    const boxWidth = col1 - col0, boxHeight = row1 - row0;
    const pieces = new Int32Array(boxWidth * boxHeight);
    const count = labelComponents(crop(labels, width, row0, col0, row1, col1).map(label => label === id), boxWidth, boxHeight, pieces);
    for (let r = 0, i = 0; r < boxHeight; r++)
      for (let c = 0; c < boxWidth; c++, i++)
        if (pieces[i]) split[(row0 + r) * width + col0 + c] = pieces[i] + total;
    total += count;
  }
  return split;
}

// inference.segment: labels (0 background) and each instance's 1-based class channel, from float16 background / foreground bits and each pixel's class
function segment(background, foreground, pixelClass, width, height, model) {
  const n = width * height, nClasses = model.classes.length;
  const isNucleus = new Uint8Array(n), isSeed = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    isNucleus[p] = Math.fround(1 - HALF[background[p]]) > model.fgThresholds[pixelClass[p]];
    isSeed[p] = HALF[foreground[p]] > model.seedThresholds[pixelClass[p]];
  }
  let labels = new Int32Array(n);
  labelComponents(isSeed, width, height, labels);
  watershed(p => Math.fround(1 - HALF[foreground[p]]), labels, isNucleus, width, height);
  labels = splitComponents(fillSmallHoles(labels, width, height, model.maxHoleArea), width, height);

  // majority class, then drop instances outside their class's area bounds and renumber
  let max = 0;
  for (let p = 0; p < n; p++) if (labels[p] > max) max = labels[p];
  const counts = new Int32Array((max + 1) * nClasses), area = new Int32Array(max + 1);
  for (let p = 0; p < n; p++) { counts[labels[p] * nClasses + pixelClass[p]]++; area[labels[p]]++; }
  const newIds = new Int32Array(max + 1), classes = [0];
  for (let id = 1; id <= max; id++) {
    let best = 0;
    for (let k = 1; k < nClasses; k++) if (counts[id * nClasses + k] > counts[id * nClasses + best]) best = k;
    if (area[id] > model.minArea[best] && area[id] < model.maxArea[best]) { newIds[id] = classes.length; classes.push(best + 1); }
  }
  for (let p = 0; p < n; p++) labels[p] = newIds[labels[p]];
  return {labels, classes};
}

// CellViT's HV-map post-processing, as cellvit/inference.segment and instance_types
const MIN_SIZE = 10;  // px, for both nuclei and their watershed seeds
const SOBEL_SIZE = 21;
const ELLIPSE_5 = [[-2, 0], [-1, -2], [-1, -1], [-1, 0], [-1, 1], [-1, 2], [0, -2], [0, -1], [0, 0], [0, 1], [0, 2], [1, -2], [1, -1], [1, 0], [1, 1], [1, 2], [2, 0]];

function removeSmall(labels, count, minSize) {
  const sizes = new Int32Array(count + 1);
  for (const label of labels) sizes[label]++;
  for (let p = 0; p < labels.length; p++) if (sizes[labels[p]] < minSize) labels[p] = 0;
}

// OpenCV's getDerivKernels: binomial smoothing and first derivative
function sobelKernels(size) {
  const binomial = n => { const row = [1]; for (let i = 0; i < n; i++) row.push(row[i] * (n - i) / (i + 1)); return row; };
  const smooth = binomial(size - 1), lower = binomial(size - 2);
  return [smooth, smooth.map((_, j) => (j ? lower[j - 1] : 0) - (lower[j] ?? 0))];
}

// 1-D correlation along rows (or down columns) with a reflected border, summed tap by tap in float64
function correlate(image, width, height, kernel, alongRows) {
  const radius = kernel.length >> 1, n = alongRows ? width : height, out = new Float64Array(image.length);
  const index = Int32Array.from({length: n + 2 * radius}, (_, i) => reflect(i - radius, n));
  for (let r = 0, p = 0; r < height; r++)
    for (let c = 0; c < width; c++, p++) {
      let sum = 0;
      for (let k = 0; k < kernel.length; k++) sum += kernel[k] * image[alongRows ? r * width + index[c + k] : index[r + k] * width + c];
      out[p] = sum;
    }
  return out;
}

// min-max normalised to [0, 1] in float32, as cv2.normalize(NORM_MINMAX); a constant map becomes 0
function minMax(values) {
  let low = Infinity, high = -Infinity;
  for (const value of values) { if (value < low) low = value; if (value > high) high = value; }
  return high > low ? Float32Array.from(values, value => (value - low) / (high - low)) : new Float32Array(values.length);
}

// scipy.ndimage.binary_fill_holes: background not 4-connected to the border becomes foreground
function fillHoles(mask, width, height) {
  const outside = new Uint8Array(mask.length), queue = new Int32Array(mask.length);
  let tail = 0;
  const visit = p => { if (!mask[p] && !outside[p]) { outside[p] = 1; queue[tail++] = p; } };
  for (let c = 0; c < width; c++) { visit(c); visit((height - 1) * width + c); }
  for (let r = 0; r < height; r++) { visit(r * width); visit(r * width + width - 1); }
  for (let head = 0; head < tail; head++) {
    const p = queue[head], row = (p / width) | 0, col = p - row * width;
    if (row > 0) visit(p - width);
    if (row < height - 1) visit(p + width);
    if (col > 0) visit(p - 1);
    if (col < width - 1) visit(p + 1);
  }
  return Uint8Array.from(outside, isOutside => !isOutside);
}

// binary erosion (every) or dilation (some) by the 5 x 5 ellipse, with pixels beyond the border counting as `border`
function morph(mask, width, height, erode, border) {
  const out = new Uint8Array(mask.length);
  for (let r = 0, p = 0; r < height; r++)
    for (let c = 0; c < width; c++, p++) {
      let hit = erode;
      for (const [dr, dc] of ELLIPSE_5) {
        const rr = r + dr, cc = c + dc;
        const value = rr < 0 || rr >= height || cc < 0 || cc >= width ? border : mask[rr * width + cc];
        if (!value === erode) { hit = !erode; break; }
      }
      out[p] = hit;
    }
  return out;
}

// labels (0 background) and each instance's 1-based type, from the nucleus mask, HV maps and each pixel's type; background-typed instances are dropped
function segmentHV({nucleus, horizontal, vertical, pixelClass}, width, height, nTypes) {
  const n = width * height;
  const blobs = new Int32Array(n);
  removeSmall(blobs, labelComponents(nucleus, width, height, blobs, 4), MIN_SIZE);
  const blb = Uint8Array.from(blobs, label => label > 0);

  // boundaries between touching nuclei: where either HV map changes steeply
  const [smooth, derivative] = sobelKernels(SOBEL_SIZE);
  const h = Float64Array.from(minMax(horizontal)), v = Float64Array.from(minMax(vertical));
  const sobelH = minMax(correlate(correlate(h, width, height, derivative, true), width, height, smooth, false));
  const sobelV = minMax(correlate(correlate(v, width, height, smooth, true), width, height, derivative, false));
  const overall = new Float64Array(n), inverted = new Float64Array(n);
  for (let p = 0; p < n; p++) {
    overall[p] = Math.max(Math.max(Math.fround(1 - sobelH[p]), Math.fround(1 - sobelV[p])) - (1 - blb[p]), 0);
    inverted[p] = (1 - overall[p]) * blb[p];
  }
  const gaussian = [0.25, 0.5, 0.25];
  const blurred = correlate(correlate(inverted, width, height, gaussian, true), width, height, gaussian, false);

  // seeds: nucleus interiors away from boundaries, filled, opened and relabelled
  let seeds = Uint8Array.from(overall, (value, p) => blb[p] && value < 0.4);
  seeds = morph(morph(fillHoles(seeds, width, height), width, height, true, 1), width, height, false, 0);
  const labels = new Int32Array(n);
  removeSmall(labels, labelComponents(seeds, width, height, labels, 4), MIN_SIZE);
  watershed(p => -blurred[p], labels, blb, width, height, 4);

  // majority type (ties to the lower), or the runner-up when that is background; background-typed instances dropped and the rest renumbered
  let max = 0;
  for (let p = 0; p < n; p++) if (labels[p] > max) max = labels[p];
  const counts = new Int32Array((max + 1) * nTypes);
  for (let p = 0; p < n; p++) counts[labels[p] * nTypes + pixelClass[p]]++;
  const newIds = new Int32Array(max + 1), classes = [0];
  for (let id = 1; id <= max; id++) {
    const count = k => counts[id * nTypes + k];
    let best = 0;
    for (let k = 1; k < nTypes; k++) if (count(k) > count(best)) best = k;
    if (best === 0) {
      let second = -1;
      for (let k = 1; k < nTypes; k++) if (second < 0 || count(k) > count(second)) second = k;
      if (count(second) > 0) best = second;
    }
    if (best > 0) { newIds[id] = classes.length; classes.push(best); }
  }
  for (let p = 0; p < n; p++) labels[p] = newIds[labels[p]];
  return {labels, classes};
}

// skimage.measure.find_contours(image, 0.5) of a binary image: marching squares, then segments joined into contours
function findContours(image, width, height) {
  const key = (r, c) => r * 2 * (2 * width + 2) + c * 2;  // points sit on the half-pixel grid
  const segments = [];
  for (let r0 = 0; r0 < height - 1; r0++)
    for (let c0 = 0; c0 < width - 1; c0++) {
      const r1 = r0 + 1, c1 = c0 + 1;
      const square = (image[r0 * width + c0] > 0.5) | (image[r0 * width + c1] > 0.5) << 1 | (image[r1 * width + c0] > 0.5) << 2 | (image[r1 * width + c1] > 0.5) << 3;
      if (square === 0 || square === 15) continue;
      const top = [r0, c0 + 0.5], bottom = [r1, c0 + 0.5], left = [r0 + 0.5, c0], right = [r0 + 0.5, c1];
      const cases = {1: [[top, left]], 2: [[right, top]], 3: [[right, left]], 4: [[left, bottom]], 5: [[top, bottom]], 6: [[right, top], [left, bottom]],
        7: [[right, bottom]], 8: [[bottom, right]], 9: [[top, left], [bottom, right]], 10: [[bottom, top]], 11: [[bottom, left]], 12: [[left, right]], 13: [[top, right]], 14: [[left, top]]};
      segments.push(...cases[square]);
    }

  const contours = new Map(), starts = new Map(), ends = new Map();
  let index = 0;
  for (const [from, to] of segments) {
    const fromKey = key(...from), toKey = key(...to);
    if (fromKey === toKey) continue;
    const [tail, tailIndex] = starts.get(toKey) ?? [null, null];
    starts.delete(toKey);
    const [head, headIndex] = ends.get(fromKey) ?? [null, null];
    ends.delete(fromKey);
    if (tail && head) {
      if (tail === head) head.push(to);
      else if (tailIndex > headIndex) {
        head.push(...tail);
        contours.delete(tailIndex);
        starts.set(key(...head[0]), [head, headIndex]);
        ends.set(key(...head.at(-1)), [head, headIndex]);
      } else {
        tail.unshift(...head);
        starts.delete(key(...head[0]));
        contours.delete(headIndex);
        starts.set(key(...tail[0]), [tail, tailIndex]);
        ends.set(key(...tail.at(-1)), [tail, tailIndex]);
      }
    } else if (!tail && !head) {
      const contour = [from, to];
      contours.set(index, contour);
      starts.set(fromKey, [contour, index]);
      ends.set(toKey, [contour, index]);
      index++;
    } else if (!head) {
      tail.unshift(from);
      starts.set(fromKey, [tail, tailIndex]);
    } else {
      head.push(to);
      ends.set(toKey, [head, headIndex]);
    }
  }
  return [...contours.entries()].sort((a, b) => a[0] - b[0]).map(([, contour]) => contour);
}

// skimage.measure.approximate_polygon: Douglas-Peucker on (row, col) points
function approximatePolygon(points, tolerance) {
  const chain = new Uint8Array(points.length), distances = new Float64Array(points.length);
  chain[0] = chain[points.length - 1] = 1;
  const pending = [[0, points.length - 1]];
  while (pending.length) {
    const [start, end] = pending.pop();
    const [r0, c0] = points[start], [r1, c1] = points[end], dr = r1 - r0, dc = c1 - c0;
    const angle = -Math.atan2(dr, dc), sin = Math.sin(angle), cos = Math.cos(angle), lineDistance = c0 * sin + r0 * cos;
    let farthest = -1;
    for (let i = start + 1; i < end; i++) {
      const [r, c] = points[i];
      const perpendicular = (r - r0) * dr + (c - c0) * dc > 0 && -(r - r1) * dr - (c - c1) * dc > 0;
      distances[i] = perpendicular ? Math.abs(r * cos + c * sin - lineDistance) : Math.min(Math.sqrt((c - c0) ** 2 + (r - r0) ** 2), Math.sqrt((c - c1) ** 2 + (r - r1) ** 2));
      if (distances[i] > tolerance && (farthest < 0 || distances[i] > distances[farthest])) farthest = i;
    }
    if (farthest >= 0) {
      for (let i = start + 1; i < end; i++) if (distances[i] > distances[farthest]) farthest = i;
      pending.push([farthest, end], [start, farthest]);
      chain[farthest] = 1;
    }
  }
  return points.filter((_, i) => chain[i]);
}

// skimage.measure.points_in_poly for one point: inside, on an edge or on a vertex all count
function pointInPolygon([x, y], ring) {
  let right = 0, left = 0;
  let x1 = ring.at(-1)[0] - x, y1 = ring.at(-1)[1] - y;
  for (const [vx, vy] of ring) {
    const x0 = vx - x, y0 = vy - y;
    if (Math.abs(x0) < 1e-12 && Math.abs(y0) < 1e-12) return true;
    if ((y0 > 0) !== (y1 > 0) && (x0 * y1 - x1 * y0) / (y1 - y0) > 0) right++;
    if ((y0 < 0) !== (y1 < 0) && (x0 * y1 - x1 * y0) / (y1 - y0) < 0) left++;
    [x1, y1] = [x0, y0];
  }
  return (right & 1) !== (left & 1) || (right & 1) === 1;
}

// how many other rings wholly contain each ring: odd depths are exclusion zones, and partly overlapping rings merge
const regionDepths = rings => rings.map((ring, i) => rings.filter((other, j) => j !== i && ring.every(point => pointInPolygon(point, other))).length);
function inRegions(point, rings, depths) {
  let deepest = -1;
  for (const [i, ring] of rings.entries()) if (depths[i] > deepest && pointInPolygon(point, ring)) deepest = depths[i];
  return deepest >= 0 && deepest % 2 === 0;
}

// top-left (x, y) of the blocks tiling each outer ring's box that overlap the regions (checked on a 64 px grid), with the ring they belong to
function regionBlocks(rings) {
  const depths = regionDepths(rings), blocks = [];
  for (const [i, ring] of rings.entries()) {
    if (depths[i]) continue;
    const xs = ring.map(point => point[0]), ys = ring.map(point => point[1]);
    const [xMin, yMin, xMax, yMax] = [Math.trunc(Math.min(...xs)), Math.trunc(Math.min(...ys)), Math.trunc(Math.max(...xs)), Math.trunc(Math.max(...ys))];
    for (let y = yMin; y < yMax; y += BLOCK)
      for (let x = xMin; x < xMax; x += BLOCK) {
        let overlaps = false;
        for (let gy = y; gy < y + BLOCK && !overlaps; gy += 64)
          for (let gx = x; gx < x + BLOCK && !overlaps; gx += 64)
            overlaps = pointInPolygon([gx, gy], ring) && inRegions([gx, gy], rings, depths);
        if (overlaps) blocks.push({x, y, ring});
      }
  }
  return {blocks, depths};
}

// whether segment a-b meets the box [x0, y0, x1, y1] (Liang–Barsky clipping)
function segmentMeetsBox(ax, ay, bx, by, x0, y0, x1, y1) {
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dy = by - ay;
  for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dy, ay - y0], [dy, y1 - ay]]) {
    if (p === 0) { if (q < 0) return false; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  return true;
}

// a block's tiles (raster order) whose centre, widened by CONTEXT slide px, may hold a nucleus the block keeps: inside its ring and outside exclusion zones
function regionTiles({x, y, scale, ring, rings, depths}, width, height, crop) {
  const cols = Math.ceil(width / crop), rows = Math.ceil(height / crop), [originX, originY] = [x - CONTEXT, y - CONTEXT];
  const hasExclusions = depths.some(depth => depth % 2);
  const [nearX0, nearY0, nearX1, nearY1] = [x - 2 * CONTEXT, y - 2 * CONTEXT, x + BLOCK + 2 * CONTEXT, y + BLOCK + 2 * CONTEXT];
  const edges = [];
  for (const boundary of hasExclusions ? rings : [ring])
    for (let i = 0; i < boundary.length; i++) {
      const [[ax, ay], [bx, by]] = [boundary[i], boundary[(i + 1) % boundary.length]];
      if (Math.max(ax, bx) >= nearX0 && Math.min(ax, bx) <= nearX1 && Math.max(ay, by) >= nearY0 && Math.min(ay, by) <= nearY1) edges.push([ax, ay, bx, by]);
    }

  // a tile crossed by a boundary is kept; otherwise it is wholly in or out, as its centre is
  const tiles = [];
  for (let row = 0; row < rows; row++)
    for (let col = 0; col < cols; col++) {
      const x0 = originX + col * crop * scale - CONTEXT, y0 = originY + row * crop * scale - CONTEXT;
      const x1 = originX + Math.min((col + 1) * crop, width) * scale + CONTEXT, y1 = originY + Math.min((row + 1) * crop, height) * scale + CONTEXT;
      const centre = [(x0 + x1) / 2, (y0 + y1) / 2];
      if (edges.some(edge => segmentMeetsBox(...edge, x0, y0, x1, y1)) || (pointInPolygon(centre, ring) && (!hasExclusions || inRegions(centre, rings, depths))))
        tiles.push(row * cols + col);
    }
  return tiles;
}

// predict_roi.segment_block plus its merge filter: the nuclei centred in the block's core, its ring and outside exclusion zones, as GeoJSON features
function blockNuclei(block, model, head = null) {
  const {width, height, x, y, scale, ring, rings, depths, firstRow = 0, keepFrom = -Infinity, keepTo = Infinity} = block;
  const {labels, classes} = model.kind === "cellvit"
    ? segmentHV(block, width, height, model.typeChannels ?? model.classes.length + 1)
    : segment(block.background, block.foreground, block.pixelClass, width, height, model);
  const {boxes} = boundingBoxes(labels, width, height);
  const [originX, originY] = [x - CONTEXT, y - CONTEXT + firstRow * scale];
  const rowSums = new Float64Array(classes.length), colSums = new Float64Array(classes.length), areas = new Float64Array(classes.length);
  for (let row = 0, p = 0; row < height; row++)
    for (let col = 0; col < width; col++, p++) {
      const id = labels[p];
      if (id) { rowSums[id] += row; colSums[id] += col; areas[id]++; }
    }

  // inference.instance_class_logits: each instance's mean nucleus-class log-probabilities, centred over classes
  const nClasses = model.classes.length, classLogProbs = block.classLogProbs;
  const logSums = classLogProbs ? new Float64Array(classes.length * nClasses) : null;
  if (classLogProbs)
    for (let p = 0; p < width * height; p++)
      if (labels[p]) for (let k = 0; k < nClasses; k++) logSums[labels[p] * nClasses + k] += HALF[classLogProbs[p * nClasses + k]];
  const round3 = value => roundHalfEven(value * 1e3) / 1e3;
  const measurements = id => {
    const means = model.classes.map((_, k) => logSums[id * nClasses + k] / areas[id]);
    const centre = means.reduce((sum, value) => sum + value, 0) / nClasses;
    return Object.fromEntries(model.classes.map((name, k) => [`logit(${name})`, round3(means[k] - centre)]));
  };
  const hasExclusions = depths.some(depth => depth % 2);
  const round = value => roundHalfEven(value * 100) / 100;
  const features = [];
  for (let id = 1; id < classes.length; id++) {
    const centre = [(colSums[id] / areas[id] + 0.5) * scale + originX, (rowSums[id] / areas[id] + 0.5) * scale + originY];
    if (centre[0] < x || centre[1] < y || centre[0] >= x + BLOCK || centre[1] >= y + BLOCK || centre[1] < keepFrom || centre[1] >= keepTo || !pointInPolygon(centre, ring)) continue;

    // exterior ring of the nucleus: longest contour of its padded mask, simplified, in slide px
    const [row0, col0, row1, col1] = boxes.subarray(id * 4, id * 4 + 4);
    const maskWidth = col1 - col0 + 2, maskHeight = row1 - row0 + 2, mask = new Uint8Array(maskWidth * maskHeight);
    for (let r = row0; r < row1; r++) for (let c = col0; c < col1; c++) mask[(r - row0 + 1) * maskWidth + c - col0 + 1] = labels[r * width + c] === id;
    const contours = findContours(mask, maskWidth, maskHeight);
    const longest = contours.reduce((best, contour) => contour.length > best.length ? contour : best);
    const simplified = approximatePolygon(longest.map(([r, c]) => [r - 1 + row0, c - 1 + col0]), 0.5);
    const outline = simplified.map(([r, c]) => [round((c + 0.5) * scale + originX), round((r + 0.5) * scale + originY)]);

    // the merge drops nuclei whose mean vertex is in an exclusion zone
    if (hasExclusions) {
      const mean = [0, 1].map(axis => outline.reduce((sum, point) => sum + point[axis], 0) / outline.length);
      if (!inRegions(mean, rings, depths)) continue;
    }

    // a CellViT++ head classifies the nucleus instead of its pixels' types; its logits are kept centred over classes
    let cls = classes[id] - 1, headMeasurements = null;
    if (head) {
      const box = [firstRow + row0, col0, firstRow + row1, col1];
      const logits = headLogits(head, model.head.hidden, nClasses, block.tokens, Math.ceil(width / PATCH), Math.floor(firstRow / PATCH), box);
      cls = logits.reduce((best, value, k) => value > logits[best] ? k : best, 0);
      const centre = logits.reduce((sum, value) => sum + value, 0) / nClasses;
      headMeasurements = Object.fromEntries(model.classes.map((name, k) => [`logit(${name})`, round3(logits[k] - centre)]));
    }
    features.push({
      type: "Feature",
      geometry: {type: "Polygon", coordinates: [outline]},
      properties: {
        objectType: "detection",
        classification: {name: model.classes[cls], color: model.colors[cls]},
        ...logSums && {measurements: measurements(id)},
        ...headMeasurements && {measurements: headMeasurements},
      },
    });
  }
  return features;
}

if (typeof module !== "undefined") module.exports = {HALF, halfBits, regionTiles, segmentMeetsBox, resample, dihedralMap, gatherPlanes, tileBatch, stitchBatch, stitchHV, stitchTokens, headLogits, segment, segmentHV, sobelKernels, blockNuclei, regionBlocks, regionDepths, inRegions, pointInPolygon, findContours, approximatePolygon};
