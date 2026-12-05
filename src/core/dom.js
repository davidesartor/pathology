export const $ = id => document.getElementById(id);
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// settings kept for the next visit, where the browser allows it (not Safari on local files)
export function remembered(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
export function remember(key, value) {
  try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

// a row of toggle buttons, one of them active: the one whose data-value is `value`
export function showChoice(group, value) {
  for (const button of group.querySelectorAll("[data-value]")) button.classList.toggle("active", button.dataset.value === String(value));
}
export function onChoice(group, choose) {
  for (const button of group.querySelectorAll("[data-value]")) button.addEventListener("click", () => choose(button.dataset.value));
}
export const isUndoKey = event => event.key === "Backspace" || event.key === "Delete" || (event.key === "z" && (event.metaKey || event.ctrlKey));
// a script from a CDN, refused unless it matches its SRI hash
export const loadScript = (src, integrity) => new Promise((resolve, reject) => document.head.append(Object.assign(document.createElement("script"), {
  src, integrity, crossOrigin: "anonymous", onload: resolve, onerror: () => reject(new Error(`could not load ${src}`)),
})));
