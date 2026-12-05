import {strokeRings, strokeTouches} from "../core/mask.js";
import {LINE_COLOR, LINE_WIDTH} from "../core/draw.js";
import {addArea, rememberAreas, undoAreas, areasChanged} from "../core/areas.js";
import {shapeTool} from "../core/tool-shape.js";

// highlights: areas of interest outlined or painted on a slide, each with its own name and colour; they are the slide's areas with rings
const ERASE_COLOR = "#ff5a5a";

export function highlightTool(pane) {
  const addHighlight = rings => { if (rings.length) addArea(pane.slide, number => ({name: `Highlight ${number}`, color: LINE_COLOR, width: LINE_WIDTH, rings})); };
  return shapeTool(pane, {
    name: "highlight", color: LINE_COLOR, eraseColor: ERASE_COLOR, width: LINE_WIDTH, dragCloses: true,
    addOutline: corners => addHighlight([corners]),
    // a paint stroke adds to the latest highlight it touches, else starts one; an erase stroke cuts every highlight it touches
    applyStroke(stroke) {
      const {slide} = pane, highlights = slide.areas.filter(area => area.rings);
      if (!stroke.erase) {
        const touched = highlights.findLast(area => strokeTouches(area.rings, stroke));
        if (!touched) return addHighlight(strokeRings([], stroke));
        rememberAreas(slide);
        touched.rings = strokeRings(touched.rings, stroke);
        return areasChanged(slide);
      }
      const touched = highlights.filter(area => strokeTouches(area.rings, stroke));
      if (!touched.length) return;
      rememberAreas(slide);
      for (const area of touched) {
        area.rings = strokeRings(area.rings, stroke);
        if (!area.rings.length) slide.areas.splice(slide.areas.indexOf(area), 1);
      }
      areasChanged(slide);
    },
    undo: () => undoAreas(pane.slide),
  });
}
