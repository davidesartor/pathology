// the view may be turned by any angle and mirrored; OSD's coordinate conversions leave the mirroring out, so these add it
export const unmirrored = (viewer, position) => viewer.viewport.getFlip() ? new OpenSeadragon.Point(viewer.viewport.getContainerSize().x - position.x, position.y) : position;
export const toImage = (viewer, position) => viewer.viewport.viewerElementToImageCoordinates(unmirrored(viewer, position));
export const toScreen = (viewer, x, y) => unmirrored(viewer, viewer.viewport.imageToViewerElementCoordinates(new OpenSeadragon.Point(x, y)));
export const straight = degrees => ((degrees + 180) % 360 + 360) % 360 - 180;

// the slide px box around what is on screen
export function onScreen(viewer) {
  const {x: width, y: height} = viewer.viewport.getContainerSize();
  const corners = [[0, 0], [width, 0], [0, height], [width, height]].map(([x, y]) => toImage(viewer, new OpenSeadragon.Point(x, y)));
  const xs = corners.map(point => point.x), ys = corners.map(point => point.y);
  return {topLeft: {x: Math.min(...xs), y: Math.min(...ys)}, bottomRight: {x: Math.max(...xs), y: Math.max(...ys)}};
}

// slide px -> screen-oriented slide px, and the box a ring spans in it
export const viewTurn = viewer => new DOMMatrix().scaleSelf(viewer.viewport.getFlip() ? -1 : 1, 1).rotateSelf(viewer.viewport.getRotation());
export function turnedBox(ring, turn) {
  const points = ring.map(([x, y]) => turn.transformPoint({x, y}));
  const xs = points.map(point => point.x), ys = points.map(point => point.y);
  return {left: Math.min(...xs), top: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys)};
}

// rings are lists of [x, y] in slide px; several filled even-odd make a shape with holes
export const ringBox = ring => ring.reduce(([x0, y0, x1, y1], [x, y]) => [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)], [Infinity, Infinity, -Infinity, -Infinity]);
export const ringArea = ring => Math.abs(ring.reduce((sum, [x0, y0], i) => sum + x0 * ring[(i + 1) % ring.length][1] - ring[(i + 1) % ring.length][0] * y0, 0)) / 2;
export const boxesMeet = ([a0, b0, a1, b1], [x0, y0, x1, y1]) => !(a0 > x1 || a1 < x0 || b0 > y1 || b1 < y0);
export function ringsPath(rings, transform = null) {
  const path = new Path2D();
  for (const ring of rings) {
    for (const [i, [x, y]] of ring.entries()) {
      const point = transform ? transform.transformPoint({x, y}) : {x, y};
      i ? path.lineTo(point.x, point.y) : path.moveTo(point.x, point.y);
    }
    path.closePath();
  }
  return path;
}
export function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
// how many other rings wholly contain each ring: at odd depths a ring is a hole in the one about it
export const ringDepths = rings => rings.map(ring => rings.filter(other => other !== ring && ring.every(point => inRing(point, other))).length);
