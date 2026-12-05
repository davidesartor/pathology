// what the page is working on, shared by every module
export const slides = [];  // one tab per slide opened so far
export const panes = [];  // each shows one of the slides with its own view and tools; the second only side by side
export const app = {
  title: document.title,
  split: false,
  linked: false,  // side by side, the pane under the pointer leads and the other follows it frame by frame
  activePane: null,  // the pane last pointed at: it leads linked views, and opened or dropped slides go to it
  // with Fingers draw off, only a pen draws and fingers pan and pinch; it turns off after the first pen stroke unless chosen by hand.
  // A web page cannot tell whether the pencil is still connected, so it starts on at every visit
  fingersDraw: true,
  fingersDrawChosen: false,
};

// what a page adds to the core: each is a list of functions, called in order
export const hooks = {
  pane: [],  // (pane): once per pane, to add its tools and wire its part of the sidebar
  overlay: [],  // (pane, view): drawn over the slide, on the overlay canvas
  capture: [],  // (pane) => (context, toImagePx, size, downsample): what is drawn over the slide in a capture, as it is when the capture starts
  controls: [],  // (pane): after the pane's controls are shown or hidden
  shown: [],  // (pane): after the pane's slide changed
  closing: [],  // (entry) => false to keep a slide open
  closed: [],  // (entry)
  replaced: [],  // (before, entry): a slide opened again under the same name
  badge: [],  // (entry) => text shown in the slide's tab
  dropped: [],  // async ({handle, folder, file}, pane) => true once a dropped file or folder that holds no slides is taken
};

export const otherPane = pane => panes.find(other => other !== pane);
export const linkedTo = pane => app.linked && app.split ? otherPane(pane) : null;
export const panesShowing = entry => panes.filter(pane => pane.slide === entry);
export const redraw = () => panes.forEach(pane => pane.draw());
// a setting shared by the panes changed: their tools show it, and they redraw
export function settingsChanged() {
  for (const pane of panes) {
    for (const tool of Object.values(pane.tools)) tool.settingsChanged?.();
    pane.draw();
  }
}
