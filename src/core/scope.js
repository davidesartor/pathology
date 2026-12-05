import {$, remembered, remember, showChoice, onChoice} from "./dom.js";
import {settingsChanged} from "./state.js";

// the simulated eyepiece, shared by both panes: its power, its field number (mm) and whether its field is shown,
// as a circle across this share of the pane's shorter side
export const eyepiece = {power: 10, fieldNumber: 22, field: false, ...remembered("eyepiece")};
export const FIELD_FILL = 0.9;
export function changeEyepiece(change) {
  Object.assign(eyepiece, change);
  remember("eyepiece", eyepiece);
  showChoice($("eyepiece-power"), eyepiece.power);
  showChoice($("field-number"), eyepiece.fieldNumber);
  settingsChanged();
}
onChoice($("eyepiece-power"), value => changeEyepiece({power: Number(value)}));
onChoice($("field-number"), value => changeEyepiece({fieldNumber: Number(value)}));
showChoice($("eyepiece-power"), eyepiece.power);
showChoice($("field-number"), eyepiece.fieldNumber);

// the screen's mm per CSS px: as calibrated (kept per device px, so it holds when the page is zoomed),
// else typical for the device: Android's dp, Apple's default display scaling, CSS's 1/96 inch
const typicalScreen = (() => {
  const agent = navigator.userAgent;
  if (/Android/.test(agent)) return {mm: 25.4 / 160, device: "Android"};
  if (/iPhone/.test(agent)) return {mm: 0.16, device: "an iPhone"};
  if (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1) return {mm: 25.4 / 132, device: "an iPad"};
  if (/Macintosh/.test(agent)) return {mm: 0.198, device: "a Mac"};
  return {mm: 25.4 / 96, device: "a desktop screen"};
})();
let calibratedMmPerDevicePx = Number(remembered("screen-mm-per-device-px")) || null;
export const screenMmPerPx = () => calibratedMmPerDevicePx ? calibratedMmPerDevicePx * (window.devicePixelRatio || 1) : typicalScreen.mm;

// calibration: the outline of a ruler length or a plug's tip, sized by a slider in screen px per mm
const REFERENCES = {cm: {width: 10}, inch: {width: 25.4}, usbc: {width: 8.25, height: 2.4, round: 1.2}, lightning: {width: 6.7, height: 1.5, round: 0.3}};
let calibrationReference = "inch";
function showCalibration() {
  const pxPerMm = Number($("calibration-scale").value), {width, height, round} = REFERENCES[calibrationReference];
  showChoice($("calibration-reference"), calibrationReference);
  $("calibration-shape").className = height ? "" : "ruler";
  Object.assign($("calibration-shape").style, {width: `${width * pxPerMm}px`, height: height ? `${height * pxPerMm}px` : "", borderRadius: round ? `${round * pxPerMm}px` : ""});
  const unchanged = Math.abs(1 / pxPerMm - screenMmPerPx()) < 5e-4;
  $("calibration-value").textContent = `${(1 / pxPerMm).toFixed(4)} mm per screen px` + (!unchanged ? "" : calibratedMmPerDevicePx ? ", as calibrated" : `, typical for ${typicalScreen.device}`);
}
$("calibrate").addEventListener("click", () => {
  $("calibration-scale").value = 1 / screenMmPerPx();
  showCalibration();
  $("calibration").returnValue = "";  // Esc keeps the last answer
  $("calibration").showModal();
});
onChoice($("calibration-reference"), value => { calibrationReference = value; showCalibration(); });
$("calibration-scale").addEventListener("input", showCalibration);
$("calibration").addEventListener("close", () => {
  const answer = $("calibration").returnValue;
  if (answer !== "save" && answer !== "default") return;
  calibratedMmPerDevicePx = answer === "save" ? 1 / Number($("calibration-scale").value) / (window.devicePixelRatio || 1) : null;
  remember("screen-mm-per-device-px", calibratedMmPerDevicePx);
  settingsChanged();
});
