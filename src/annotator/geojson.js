import {app} from "../core/state.js";
import {saveFile} from "../core/capture.js";

// reading and writing GeoJSON, as QuPath does
// a FeatureCollection, a Feature, or QuPath's plain feature array
export const featuresOf = json => Array.isArray(json) ? json : json.features ?? [json];
export const readFeatures = async file => featuresOf(JSON.parse(await file.text()));

// big files are read feature by feature: a browser string holds at most ~512 MB, and merged predictions can be larger.
// Yields [features, fraction read]; features are the objects directly inside the first array (a FeatureCollection's "features")
export const STREAM_BYTES = 64 * 2 ** 20;
export async function* streamFeatures(file) {
  const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
  let depth = 0, featuresDepth = 0, inString = false, escaped = false, pending = "", charsRead = 0;
  for (let chunk; !(chunk = await reader.read()).done;) {
    const text = chunk.value, features = [];
    let start = pending ? 0 : -1;
    for (let i = 0; i < text.length; i++) {
      const char = text.charCodeAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (char === 92) escaped = true;  // backslash
        else if (char === 34) inString = false;  // quote
      } else if (char === 34) inString = true;
      else if (char === 123 || char === 91) {  // { or [
        depth++;
        if (char === 91 && !featuresDepth) featuresDepth = depth;
        else if (char === 123 && featuresDepth && depth === featuresDepth + 1) start = i;
      } else if (char === 125 || char === 93) {  // } or ]
        if (char === 125 && featuresDepth && depth === featuresDepth + 1) {
          features.push(JSON.parse(pending + text.slice(start, i + 1)));
          pending = "";
          start = -1;
        }
        depth--;
      }
    }
    if (start >= 0) pending += text.slice(start);
    charsRead += text.length;
    yield [features, charsRead / file.size];
  }
}

// a file's polygons that are not nuclei are regions: ROIs, with holes as exclusion zones
export const isRegion = ({geometry, properties}) => ["Polygon", "MultiPolygon"].includes(geometry?.type) && properties?.objectType !== "detection";
export const isRegionsOnly = features => features.length > 0 && features.every(isRegion);
export const regionRings = features => features.filter(isRegion).flatMap(({geometry}) => geometry.type === "Polygon" ? geometry.coordinates : geometry.coordinates.flat());

// saved where the user picks (Chrome) or as a download; whether it was saved. `parts` are the file's text, in pieces
export async function saveGeoJSON(suggestedName, parts) {
  try {
    return await saveFile(suggestedName, "geojson", () => new Blob(parts, {type: "application/geo+json"}));
  } catch (error) {
    app.activePane.setLoading(`could not save: ${error.message}`);
    return false;
  }
}
export const featureCollection = features => [JSON.stringify({type: "FeatureCollection", features})];
