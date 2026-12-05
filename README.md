# Pathology slide viewer

Whole-slide image viewer and annotator that runs entirely in the browser.

- **Viewer:** https://davidesartor.github.io/pathology/slide-viewer.html
  Open TIFF (including Philips), SVS, NDPI, Hamamatsu VMS/VMU, Leica SCN, Ventana BIF, Sakura SVSlide, Zeiss CZI, Olympus VSI, MRXS and DICOM slides, view them at the magnification of a microscope objective or within a microscope's field of view, rotate/flip, highlight areas, measure and capture images with a scale bar.
- **Annotator:** https://davidesartor.github.io/pathology/slide-annotator.html
  Everything above, plus GeoJSON overlays, ROIs, annotations you can edit after drawing them, dots placed by hand to count cells of each class (inside the ROIs, with lymphocyte ratios and densities), and in-browser nucleus detection with HoVer-NeXt and CellViT++ models.

Each page is a single HTML file. You can also download it and open it locally by double-clicking; there is nothing to install. Both pages work on computers, iPads and phones; MRXS, Hamamatsu VMS/VMU and Olympus VSI slides, which are folders, need a computer (for VSI, open the folder holding the .vsi file and its _name_ folder). A DICOM slide opens as its folder, or by picking all of its .dcm files at once.

## Disclaimer

**Research and educational use only. This is not a medical device.** It has no CE marking, FDA clearance or any other regulatory approval. Do not use it for diagnosis, treatment or any other clinical decision.

Displayed images, measurements, scale bars, detections and classifications may be inaccurate or incomplete. Check anything that matters against a validated system.

The software is provided "as is", without warranty of any kind, and the authors accept no liability for its use (see [LICENSE](LICENSE)). You are responsible for using it in line with the data-protection law (e.g. GDPR) and institutional rules that apply to your slides.

## Privacy

Slides are read from your device with the browser's File API. They are never uploaded. The page's Content-Security-Policy limits network access to the pinned, integrity-checked libraries listed below and to the Zenodo model downloads, and it blocks form submissions.

This is a technical safeguard, not a guarantee. Browser extensions, a modified copy of the page or your own network setup are outside its control.

## Third-party components

These are loaded at runtime from their original sources and are not redistributed here. Each is under its own licence.

| Component | Source | Licence |
|---|---|---|
| OpenSeadragon 5.0.1 | jsDelivr | BSD-3-Clause |
| geotiff.js 3.0.5 | jsDelivr | MIT |
| @cornerstonejs/codec-openjpeg 1.3.6 (OpenJPEG) | jsDelivr | MIT (OpenJPEG: BSD-2-Clause) |
| jpegxr 0.3.0 (Microsoft jxrlib), loaded only for JPEG XR slides | jsDelivr | BSD-3-Clause |
| @jsquash/jxl 1.3.0 (libjxl), loaded only for JPEG XL slides | jsDelivr | Apache-2.0 (libjxl: BSD-3-Clause) |
| onnxruntime-web 1.30.0 (annotator only) | jsDelivr | MIT |
| HoVer-NeXt weights, Lizard/PanNuke ([Zenodo 10635618](https://zenodo.org/records/10635618)) | Zenodo | CC BY-NC-SA 4.0 (non-commercial) |
| HoVer-NeXt weights, PUMA melanoma ([Zenodo 15526308](https://zenodo.org/records/15526308)) | Zenodo | CC BY 4.0 |
| HoVer-NeXt weights, PUMA melanoma, ten classes ([Zenodo 13881999](https://zenodo.org/records/13881999)) | Zenodo | CC BY 4.0 |
| CellViT++ weights ([Zenodo 15024474](https://zenodo.org/records/15024474)) | Zenodo | Set by the CellViT authors; trained on PanNuke (CC BY-NC-SA 4.0) |
| CellViT++ PUMA melanoma classifiers, three and ten classes ([Zenodo 14894011](https://zenodo.org/records/14894011)) | Zenodo | CC BY-NC 4.0 (non-commercial) |

The model weights are downloaded into your browser only when you choose to run detection. Their licences (some non-commercial) apply to that use. If you use their outputs in a publication, cite the original model papers.

## Development

The two pages are built from `src/`; edit there, never the built files, then run

```bash
python build.py
```

and commit `slide-viewer.html` and `slide-annotator.html` along with the change (the tests fail if they are stale). The build needs only Python: it pastes the parts together, so each page stays one file that works when opened from disk.

- `src/core/` is what both pages share. A page is one or two **panes** (`pane.js`), each showing a slide in its own viewer with one **tool** on at a time (`tool-*.js`); each slide format has its reader (`tiff.js`, `ndpi.js`, `mrxs.js`, `dicom.js`, `czi.js`, ...) over the shared `pyramid.js` and `codecs.js`, `slides.js` picks the reader, and `state.js` lists the hooks a page adds to.
- `src/viewer/` adds highlights. `src/annotator/` adds layers of nuclei, ROIs and dots over each slide, and nucleus detection (`nuclei-lib.js` is shared with its worker, `models.json` holds the model graphs).
- Each page's `page.html` is its shell, with `{{include file}}` for markup and styles and `{{bundle main.js}}` for its script: the ES modules `main.js` imports, joined into one classic script, since browsers do not load modules from a page opened as a file. So modules import with `import {a, b} from "./file.js";` on one line, export only named top-level declarations, and share one namespace.

## Tests

```bash
uv run pytest --browser-channel chrome
uv run pytest --browser webkit
```
