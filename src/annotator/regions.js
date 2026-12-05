import {ringArea} from "../core/geometry.js";

// regions (the ROIs and annotations shown) and what is counted inside them. pointInPolygon and regionDepths are nuclei-lib's,
// so the counts nest regions as detection does
// the ROIs and annotations shown among a slide's layers: nuclei outside them are left out of the counts and hidden
export const shownRings = from => from.flatMap(layer => [...layer.classes.values()]).filter(cls => !cls.detection && cls.visible).flatMap(cls => cls.rings);
// with their nesting depths, kept with the slide until the rings change
export const NO_REGIONS = {rings: [], depths: []};
export function shownRegions(from) {
  const slide = from[0]?.slide;
  if (!slide) return NO_REGIONS;
  const rings = shownRings(from), cache = slide.regions ?? NO_REGIONS;
  if (rings.length !== cache.rings.length || rings.some((ring, i) => ring !== cache.rings[i])) slide.regions = {rings, depths: regionDepths(rings)};
  return slide.regions ?? NO_REGIONS;
}

export function regionList({rings, depths}) {
  const regions = [];
  for (const [i, ring] of rings.entries()) if (depths[i] % 2 === 0) {
    const holes = rings.filter((hole, j) => depths[j] === depths[i] + 1 && pointInPolygon(hole[0], ring));
    regions.push({ring, number: regions.length + 1, area: ringArea(ring) - holes.reduce((sum, hole) => sum + ringArea(hole), 0)});
  }
  return regions;
}

// each nucleus class's count inside the shown regions (all of it if none), in all and per region, cached until either changes
export function insideCounts(layer) {
  const nuclei = [...layer.classes.values()].filter(cls => cls.detection && !cls.halo);
  const {rings, depths} = shownRegions(layer.slide.layers);
  const key = `${nuclei.map(cls => cls.count)}|${hashText(JSON.stringify(rings))}`;
  if (layer.inside?.key === key) return layer.inside;

  // even-odd nesting as in detection: a nucleus is in the region of the deepest ring about it, unless that is an exclusion zone;
  // each ring's box is checked first
  const regions = regionList({rings, depths});
  const regionOf = rings.map(ring => regions.findIndex(region => region.ring === ring));
  const boxes = rings.map(ring => { const xs = ring.map(point => point[0]), ys = ring.map(point => point[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; });
  const regionAt = (x, y) => {
    let deepest = -1, region = -1;
    for (const [i, [x0, y0, x1, y1]] of boxes.entries())
      if (depths[i] > deepest && x >= x0 && x <= x1 && y >= y0 && y <= y1 && pointInPolygon([x, y], rings[i])) [deepest, region] = [depths[i], regionOf[i]];
    return region;
  };
  const countPerRegion = cls => {
    const perRegion = new Array(regions.length).fill(0);
    for (let i = 0; i < cls.centres.length; i += 2) { const region = regionAt(cls.centres[i], cls.centres[i + 1]); if (region >= 0) perRegion[region]++; }
    return perRegion;
  };

  const mmPerPx = layer.slide?.mpp ? layer.slide.mpp / 1000 : null;
  const perRegion = new Map(nuclei.map(cls => [cls, rings.length ? countPerRegion(cls) : []]));
  const counts = new Map(nuclei.map(cls => [cls, rings.length ? perRegion.get(cls).reduce((sum, count) => sum + count, 0) : cls.count]));
  const areaMm2 = regions.length && mmPerPx ? regions.reduce((sum, region) => sum + region.area, 0) * mmPerPx ** 2 : null;
  const byRegion = regions.map((region, r) => ({
    number: region.number, areaMm2: mmPerPx ? region.area * mmPerPx ** 2 : null, counts: new Map(nuclei.map(cls => [cls, perRegion.get(cls)[r]])),
  }));
  return layer.inside = {key, counts, areaMm2, inROI: rings.length > 0, byRegion};
}

// lymphocytes / (lymphocytes + tumor cells), lymphocytes / all nuclei and lymphocytes per mm², over the given nuclei counts
export const LYMPHOCYTE = /^(lymphocytes?|inflammatory)$/i, TUMOR = /^(tumou?r|neoplastic)$/i;
export function lymphocyteStats(counts, areaMm2) {
  const nuclei = [...counts.keys()];
  const lymphocytes = nuclei.filter(cls => LYMPHOCYTE.test(cls.name)), tumor = nuclei.filter(cls => TUMOR.test(cls.name));
  if (!lymphocytes.length) return null;
  const sum = classes => classes.reduce((total, cls) => total + counts.get(cls), 0);
  return {lymphocyteName: lymphocytes[0].name, tumorName: tumor[0]?.name, lymphocytes: sum(lymphocytes), tumor: sum(tumor), total: sum(nuclei), areaMm2};
}

// with two or more regions shown, a table of each one's counts, area and lymphocyte figures, a column per region
export function regionTable(byRegion) {
  const table = document.createElement("table");
  const row = (heading, cells, title) => {
    const tr = table.insertRow();
    tr.insertCell().textContent = heading;
    if (title) tr.title = title;
    for (const cell of cells) tr.insertCell().textContent = cell;
  };
  const percent = (part, whole) => whole ? `${(100 * part / whole).toFixed(1)}%` : "–";
  row("ROI", byRegion.map(region => region.number), "numbered as on the slide");
  for (const cls of byRegion[0].counts.keys()) row(cls.name, byRegion.map(region => region.counts.get(cls).toLocaleString()));
  if (byRegion[0].areaMm2 !== null) row("mm²", byRegion.map(region => region.areaMm2.toFixed(2)), "area, less its exclusion zones");
  const stats = byRegion.map(region => lymphocyteStats(region.counts, region.areaMm2));
  if (stats[0]) {
    const {lymphocyteName: l, tumorName: t} = stats[0];
    if (t) row(`${l} / (${l} + ${t})`, stats.map(stat => percent(stat.lymphocytes, stat.lymphocytes + stat.tumor)));
    row(`${l} / all`, stats.map(stat => percent(stat.lymphocytes, stat.total)), `${l} / all nuclei`);
    if (stats[0].areaMm2 !== null) row(`${l} per mm²`, stats.map(stat => stat.areaMm2 ? Math.round(stat.lymphocytes / stat.areaMm2).toLocaleString() : "–"));
  }
  const wrapper = document.createElement("div");
  wrapper.className = "per-roi";
  wrapper.append(table);
  return wrapper;
}

export function statsNote(stats, inROI) {
  const {lymphocyteName: l, tumorName: t, lymphocytes, tumor, total, areaMm2} = stats;
  const lines = [];
  if (t && lymphocytes + tumor) lines.push(`${l} / (${l} + ${t}): ${(100 * lymphocytes / (lymphocytes + tumor)).toFixed(1)}%`);
  if (total) lines.push(`${l} / all nuclei: ${(100 * lymphocytes / total).toFixed(1)}%`);
  if (areaMm2) lines.push(`${l}: ${Math.round(lymphocytes / areaMm2).toLocaleString()} per mm² (${areaMm2.toFixed(1)} mm² of ROI)`);
  lines.push(inROI ? "counted inside the ROIs and annotations shown" : "counted over the whole layer: show an ROI for per mm²");
  const note = document.createElement("p");
  note.className = "note stats";
  note.textContent = lines.join("\n");
  return note;
}

export function hashText(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

