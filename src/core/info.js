import {$, remembered, remember} from "./dom.js";
import {roundMicrons, micronsText} from "./draw.js";

// a pane's slide info in the sidebar (what the scanner wrote, and its label, macro and thumbnail images),
// and its scale bar: a round length at most 120 screen px long
export function attachInfo(pane) {
  const {part} = pane;
  let shown = null;
  // the info box opens as it was last left, or open on wide screens
  part("metadata").open = remembered("slide-info-open") ?? innerWidth >= 700;
  part("metadata").addEventListener("toggle", () => remember("slide-info-open", part("metadata").open));

  // an associated image full size; labels are often scanned upside down, so each slide keeps the turns its images were given
  async function showAssociated(slide, name, blob) {
    const view = $("associated-view"), canvas = view.querySelector("canvas");
    const image = await createImageBitmap(blob), turns = slide.associatedTurns ??= {};
    const draw = () => {
      const turn = turns[name] ?? 0, sideways = turn % 2;
      [canvas.width, canvas.height] = sideways ? [image.height, image.width] : [image.width, image.height];
      const context = canvas.getContext("2d");
      context.translate(canvas.width / 2, canvas.height / 2);
      context.rotate(turn * Math.PI / 2);
      context.drawImage(image, -image.width / 2, -image.height / 2);
    };
    view.querySelector("[data-rotate]").onclick = () => { turns[name] = ((turns[name] ?? 0) + 1) % 4; draw(); };
    view.querySelector("h2").textContent = name[0].toUpperCase() + name.slice(1);
    draw();
    view.showModal();
  }

  pane.hideInfo = () => { part("info").hidden = part("metadata").hidden = true; };
  pane.showInfo = scale => {
    const {slide} = pane;
    part("info").hidden = part("metadata").hidden = false;
    if (shown !== slide) {
      shown = slide;
      part("metadata").querySelector("table").replaceChildren(...slide.metadata.map(row => {
        const tr = document.createElement("tr");
        tr.append(...row.map(text => Object.assign(document.createElement("td"), {textContent: text})));
        return tr;
      }));
      slide.associatedUrls ??= (slide.associated ?? []).map(([name, blob]) => [name, URL.createObjectURL(blob)]);
      part("associated").replaceChildren(...slide.associatedUrls.map(([name, url], i) => {
        const button = Object.assign(document.createElement("button"), {title: `show the ${name} image full size`});
        button.append(Object.assign(document.createElement("img"), {src: url, alt: ""}), name);
        button.addEventListener("click", () => showAssociated(slide, name, slide.associated[i][1]));
        return button;
      }));
    }
    part("scale").hidden = !slide.mpp;
    if (!slide.mpp) return;
    const micronsPerScreenPx = slide.mpp / scale;
    const microns = roundMicrons(120 * micronsPerScreenPx);
    part("scale-bar").style.width = `${microns / micronsPerScreenPx}px`;
    part("scale-label").textContent = micronsText(microns);
  };
}
