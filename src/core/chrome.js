import {$, remembered, remember} from "./dom.js";

// the research-use notice, once per browser
export function showDisclaimer() {
  if (!remembered("disclaimer-seen")) $("disclaimer").showModal();
  remember("disclaimer-seen", 1);
}

// the sidebar folds to a strip of buttons; it starts open where there is room (not on an upright iPad), then as last left.
// On a phone it is a sheet over the slide, so it starts folded there and is not remembered
export const phone = matchMedia("(max-width: 760px), (max-height: 500px)");
export const side = {collapsed: false};
export function setSideCollapsed(collapsed) {
  side.collapsed = collapsed;
  document.body.classList.toggle("side-collapsed", collapsed);
  $("toggle-side").dataset.tip = collapsed ? "Show layers" : "Hide layers";
  if (!phone.matches) remember("side-collapsed", collapsed);
}
const restoreSide = () => setSideCollapsed(phone.matches || (remembered("side-collapsed") ?? innerWidth < 1000));
restoreSide();
phone.addEventListener("change", restoreSide);
$("toggle-side").addEventListener("click", () => setSideCollapsed(!side.collapsed));
$("fold-side").addEventListener("click", () => setSideCollapsed(true));

// short names for the icon controls: on hover with a mouse or pen, and while pressed and briefly after on touch screens
const tip = Object.assign(document.createElement("div"), {className: "tip", hidden: true});
document.body.append(tip);
let tipTimer, tipFor = null;
const showTip = (target, touch) => {
  const name = Object.assign(document.createElement("b"), {textContent: target.dataset.tip});
  const detail = !touch && target.dataset.tipDetail && Object.assign(document.createElement("span"), {textContent: target.dataset.tipDetail});
  tip.replaceChildren(name, ...(detail ? [detail] : []));
  tip.hidden = false;
  const box = target.getBoundingClientRect(), size = tip.getBoundingClientRect();
  tip.style.left = `${Math.max(8, Math.min(box.left + box.width / 2 - size.width / 2, innerWidth - size.width - 8))}px`;
  tip.style.top = `${box.top - size.height - 8 > 0 ? box.top - size.height - 8 : box.bottom + 8}px`;
};
const hideTip = () => { clearTimeout(tipTimer); tipFor = null; tip.hidden = true; };
document.addEventListener("pointerover", event => {
  const target = event.target.closest?.("[data-tip]");
  if (event.pointerType === "touch" || !target || target === tipFor) return;
  hideTip();
  tipFor = target;
  tipTimer = setTimeout(() => showTip(target, false), 300);
});
document.addEventListener("pointerout", event => {
  if (event.pointerType !== "touch" && !tipFor?.contains(event.relatedTarget)) hideTip();
});
document.addEventListener("pointerdown", event => {
  hideTip();
  const target = event.target.closest?.("[data-tip]");
  if (event.pointerType !== "touch" || !target) return;
  showTip(target, true);
  tipFor = target;
});
document.addEventListener("pointerup", event => {
  if (event.pointerType === "touch" && tipFor) tipTimer = setTimeout(hideTip, 1500);
});

// the settings and help popovers: one open at a time, beside the button that opened it, closed by a click elsewhere or Esc
const closePopovers = () => {
  for (const popover of document.querySelectorAll(".pop")) popover.hidden = true;
  for (const button of document.querySelectorAll("[data-pop]")) button.classList.remove("active");
};
function placePopover(popover, button) {
  const bar = button.closest(".hud").getBoundingClientRect(), anchor = button.getBoundingClientRect();
  const clamp = (value, size, room) => Math.max(8, Math.min(value, room - size - 8));
  if (bar.height > bar.width) {  // a vertical bar: to its right, level with the button
    popover.style.left = `${bar.right + 8}px`;
    popover.style.top = `${clamp(anchor.top, popover.offsetHeight, innerHeight)}px`;
  } else {  // a horizontal bar: above it, centred on the button
    popover.style.left = `${clamp(anchor.left + anchor.width / 2 - popover.offsetWidth / 2, popover.offsetWidth, innerWidth)}px`;
    popover.style.top = `${Math.max(8, bar.top - 8 - popover.offsetHeight)}px`;
  }
}
document.addEventListener("click", event => {
  const button = event.target.closest("[data-pop]");
  if (!button) return;
  const popover = $(button.dataset.pop), open = popover.hidden;
  closePopovers();
  if (!open) return;
  popover.hidden = false;
  button.classList.add("active");
  placePopover(popover, button);
});
document.addEventListener("pointerdown", event => { if (!event.target.closest(".pop, [data-pop], dialog")) closePopovers(); });
window.addEventListener("keydown", event => { if (event.key === "Escape") closePopovers(); });
