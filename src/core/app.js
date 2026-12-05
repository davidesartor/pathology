import {panes, app} from "./state.js";
import {showDisclaimer} from "./chrome.js";
import {createPane} from "./pane.js";

// the page starts once its hooks are in place: two panes, the second shown only side by side
export function start() {
  showDisclaimer();
  createPane(0);
  createPane(1);
  panes[1].root.hidden = panes[1].side.hidden = true;
  app.activePane = panes[0];
  // the first pane's viewer and slide by name, for scripting the page from the console and the tests
  Object.defineProperties(window, {viewer: {get: () => panes[0].viewer}, slide: {get: () => panes[0].slide}});
}
