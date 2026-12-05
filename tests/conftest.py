import base64
import functools
import re
import http.server
import threading
import time
from pathlib import Path

import numpy as np
import pytest
from playwright.sync_api import Page

from slides import pattern, write_dicom, write_sakura, write_czi, write_vsi, write_vms, write_vmu, write_leica, write_mrxs, write_ndpi, write_philips, write_tiff, write_ventana

ROOT = Path(__file__).parent.parent
PAGES = ["slide-viewer.html", "slide-annotator.html"]
SIZE = {"width": 1320, "height": 800}  # a 1000 × 800 stage beside the 320 px sidebar


@pytest.fixture(scope="session")
def server():
    """The repo served over HTTP, as GitHub Pages serves it."""
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass
    handler = functools.partial(Quiet, directory=ROOT)
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{httpd.server_port}"
    httpd.shutdown()


@pytest.fixture(scope="session")
def browser_context_args(browser_context_args):
    return {**browser_context_args, "viewport": SIZE, "device_scale_factor": 1, "accept_downloads": True}


def wait_for(page: Page, expression: str, timeout: float = 30):
    """Poll a JS expression until truthy; wait_for_function needs eval, which the page's CSP forbids in WebKit."""
    deadline = time.monotonic() + timeout
    while not (value := page.evaluate(expression)):
        if time.monotonic() > deadline:
            raise TimeoutError(f"{expression} still falsy; loading: {page.evaluate('$(\"loading\").textContent')!r}")
        time.sleep(0.05)
    return value


def load(page: Page, server: str, name: str) -> Page:
    # the save picker would block; without it the pages save as downloads
    page.add_init_script("window.showSaveFilePicker = undefined")
    page.add_init_script("localStorage.setItem('disclaimer-seen', '1')")  # the first-visit notice would block every click
    page.goto(f"{server}/{name}")
    wait_for(page, "typeof viewer !== 'undefined' && viewer.isOpen !== undefined")
    return page


def settle(page: Page):
    """Wait until the slide is open and every tile in view is drawn."""
    wait_for(page, "slide?.source && viewer.world.getItemCount() > 0 && viewer.world.getItemAt(0).getFullyLoaded()")
    page.evaluate("new Promise(requestAnimationFrame)")


def open_files(page: Page, *paths: Path):
    page.set_input_files("#slide-file", [str(path) for path in paths])
    settle(page)


def open_folder(page: Page, folder: Path):
    page.set_input_files("#slide-folder", str(folder))
    settle(page)


def pointer_at(page: Page, x: int, y: int) -> tuple[int, int]:
    """Move the mouse to screen (x, y) and return the slide px the page's readout names there."""
    page.mouse.move(x, y)
    page.evaluate("new Promise(requestAnimationFrame)")
    status = page.evaluate("$('status').textContent")
    slide_x, slide_y = map(int, re.search(r"x (-?\d+)  y (-?\d+)", status).groups())
    return slide_x, slide_y


def drag(page: Page, start: tuple[float, float], end: tuple[float, float]):
    """Press at start, move to end in steps, release."""
    page.mouse.move(*start)
    page.mouse.down()
    page.mouse.move(*end, steps=10)
    page.mouse.up()


def open_settings(page: Page):
    """Open the microscope and screen settings popover."""
    if page.locator("#settings").is_hidden():
        page.click("#open-settings")


def set_view(page: Page, rotation: float, flip: bool):
    """Turn and mirror the view with the page's own controls."""
    page.locator("#rotation").fill(str(rotation))
    if page.evaluate("viewer.viewport.getFlip()") != flip:
        page.click("#flip")
    page.evaluate("new Promise(requestAnimationFrame)")
    settle(page)


TILE = 512


def read_tile(page: Page, downsample: int, x: int, y: int) -> np.ndarray:
    """RGBA of the screen tile at column x, row y of the 1/downsample level, as the page's tile source draws it."""
    data = page.evaluate("""async ([downsample, x, y]) => {
        const {source} = slide;
        const src = source.getTileUrl(source.maxLevel - Math.log2(downsample), x, y);
        const bitmap = await new Promise((resolve, reject) =>
            source.downloadTileStart({src, finish: (data, request, error) => error ? reject(new Error(error)) : resolve(data)}));
        const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
        context.drawImage(bitmap, 0, 0);
        const bytes = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
        let text = "";
        for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return [bitmap.width, bitmap.height, btoa(text)];
    }""", [downsample, x, y])
    width, height, pixels = data
    return np.frombuffer(base64.b64decode(pixels), np.uint8).reshape(height, width, 4)


def read_level(page: Page, downsample: int) -> np.ndarray:
    """The whole slide at 1/downsample, stitched from its screen tiles."""
    width, height = page.evaluate("[slide.width, slide.height]")
    width, height = -(-width // downsample), -(-height // downsample)
    rows = [np.concatenate([read_tile(page, downsample, x, y) for x in range(-(-width // TILE))], axis=1) for y in range(-(-height // TILE))]
    return np.concatenate(rows, axis=0)


@pytest.fixture(params=PAGES)
def app(request, page: Page, server: str) -> Page:
    return load(page, server, request.param)


@pytest.fixture
def annotator(page: Page, server: str) -> Page:
    return load(page, server, "slide-annotator.html")


@pytest.fixture
def viewer(page: Page, server: str) -> Page:
    return load(page, server, "slide-viewer.html")


@pytest.fixture(scope="session")
def tiffs(tmp_path_factory) -> dict[str, tuple[Path, list[np.ndarray]]]:
    """name -> (path, stored levels); level 0 above the pages' 64 MB whole-image decode, so both tile paths run."""
    folder = tmp_path_factory.mktemp("tiff")
    image = pattern(4000, 6000)
    return {
        "ome_zlib": (folder / "ome_zlib.ome.tiff", write_tiff(folder / "ome_zlib.ome.tiff", image, 4, subifds=True, compression="zlib")),
        "pages_lzw": (folder / "pages_lzw.tiff", write_tiff(folder / "pages_lzw.tiff", image, 4, subifds=False, compression="lzw")),
        "pages_jpeg": (folder / "pages_jpeg.tiff", write_tiff(folder / "pages_jpeg.tiff", image, 4, subifds=False, compression="jpeg")),  # tagged YCbCr
    }


@pytest.fixture(scope="session")
def codec_tiffs(tmp_path_factory) -> dict[str, tuple[Path, list[np.ndarray]]]:
    """Small lossless TIFFs in the codecs that need more than geotiff.js's defaults: name -> (path, stored levels)."""
    folder = tmp_path_factory.mktemp("codecs")
    codecs = {"zstd": None, "webp": {"lossless": True}, "jpegxl": {"lossless": True}, "jpegxr": {"level": 1.0}, "jpeg2000": {"reversible": True}}
    return {name: (folder / f"{name}.tiff", write_tiff(folder / f"{name}.tiff", pattern(700, 900, 13), 2, subifds=False, compression=name, compressionargs=args))
            for name, args in codecs.items()}


@pytest.fixture(scope="session")
def hamamatsu_folders(tmp_path_factory) -> dict[str, Path]:
    """Hamamatsu VMS (a 2 x 2 grid of JPEGs, a map and a macro photo) and VMU (NGR images) slide folders."""
    root = tmp_path_factory.mktemp("hamamatsu")
    write_vms(root / "vms", pattern(768, 1088, 14), ([576], [448]), macro=pattern(50, 120, 3))
    write_vmu(root / "vmu", pattern(500, 640, 15))
    return {"vms": root / "vms" / "slide.vms", "vmu": root / "vmu" / "slide.vmu"}


@pytest.fixture(scope="session")
def sakura(tmp_path_factory) -> dict[str, Path]:
    """Sakura SVSlide databases: with an id index, three focal planes and a tile never scanned; and with no index, on bigger pages."""
    folder = tmp_path_factory.mktemp("sakura")
    photos = dict(label=pattern(60, 100, 17), macro=pattern(80, 200, 18), thumbnail=pattern(70, 100, 19))
    write_sakura(folder / "indexed.svslide", pattern(700, 1000, 16), 3, focal_planes=3, missing={(1, 1)}, **photos)
    write_sakura(folder / "scanned.svslide", pattern(700, 1000, 16), 3, index=False, page_size=4096, **photos)
    return {"indexed": folder / "indexed.svslide", "scanned": folder / "scanned.svslide"}


@pytest.fixture(scope="session")
def czis(tmp_path_factory) -> dict[str, Path]:
    """Zeiss CZIs of two scenes, at negative slide positions, whose overlapping tiles are drawn in order: uncompressed, and Zstandard
    with no header and with the 3-byte header; with a JPG label and a macro stored as a CZI of its own."""
    folder = tmp_path_factory.mktemp("czi")
    scenes = [(pattern(600, 800, 20), (-5000, 3000)), (pattern(400, 512, 21), (-4000, 3300))]
    for how in ["raw", "zstd0", "zstd1"]:
        write_czi(folder / f"{how}.czi", scenes, 3, compression=how, overlap=16, label=pattern(60, 100, 22), macro=pattern(80, 200, 23))
    return {how: folder / f"{how}.czi" for how in ["raw", "zstd0", "zstd1"]}


@pytest.fixture(scope="session")
def vsis(tmp_path_factory) -> dict[str, tuple[Path, list[np.ndarray]]]:
    """name -> (folder holding a VSI slide, its stored levels): JPEG 2000 (lossless), JPEG and raw BGR tiles, on a grid shifted by a
    tile origin, with a tile never scanned, an overview pyramid and a thumbnail photo."""
    root = tmp_path_factory.mktemp("vsi")
    found = {}
    for how in ["j2k", "jpeg", "raw"]:
        (root / how).mkdir()
        levels = write_vsi(root / how, f"V-{how}", pattern(700, 900, 30), 3, compression=how, origin=(-32, -16), overview=pattern(300, 150, 31),
                           thumbnail=pattern(60, 40, 32), missing={(1, 1)})
        found[how] = (root / how, levels)
    return found


@pytest.fixture(scope="session")
def mrxs(tmp_path_factory) -> dict[str, Path]:
    """name -> MRXS slide folder: a plain camera grid, and stitched overlapping photos with one never scanned."""
    root = tmp_path_factory.mktemp("mrxs")
    photo, grid, overlap = (128, 160), (5, 6), 20
    rows, cols = np.meshgrid(np.arange(grid[0]) * (photo[0] - overlap), np.arange(grid[1]) * (photo[1] - overlap), indexing="ij")
    jitter = np.random.default_rng(0).integers(0, 3, (*grid, 2)) * 4  # multiples of 4, so every level's photos sit on whole px
    return {
        "grid": write_mrxs(root / "grid", "grid", photo, grid, 3, None, 0),
        "stitched": write_mrxs(root / "stitched", "stitched", photo, grid, 3, np.stack([rows, cols], -1) + jitter, overlap, missing={8},
                               associated={"ScanDataLayer_SlideBarcode": pattern(60, 80, 2), "ScanDataLayer_SlideThumbnail": pattern(100, 300, 3), "ScanDataLayer_SlidePreview": pattern(40, 120, 4)}),
    }


@pytest.fixture(scope="session")
def ndpis(tmp_path_factory) -> dict[str, tuple[Path, list[np.ndarray]]]:
    """name -> (path, stored levels). "plain" reads as OpenSlide does: 4:4:4 JPEGs whose levels are whole restart intervals, another
    focal plane and a macro photo. "edges" has 4:2:0 JPEGs, part-filled intervals at the right and bottom, which OpenSlide drops, and no MCU starts tag.
    "large" starts past 4 GB (a sparse gap), so its offsets need the high words NDPI keeps after each directory."""
    folder = tmp_path_factory.mktemp("ndpi")
    return {
        "plain": (folder / "plain.ndpi", write_ndpi(folder / "plain.ndpi", pattern(4096, 6144), 4, macro=pattern(200, 500, 5), focal_plane=True)),
        "edges": (folder / "edges.ndpi", write_ndpi(folder / "edges.ndpi", pattern(2004, 2996, 6), 3, subsampling=2, list_starts=False)),
        "large": (folder / "large.ndpi", write_ndpi(folder / "large.ndpi", pattern(1024, 1536, 7), 3, base=2 ** 32 + 4096)),
    }


@pytest.fixture(scope="session")
def vendor_tiffs(tmp_path_factory) -> dict[str, Path]:
    """TIFFs whose layout is in the scanner's XML: Philips (padded levels, two tiles never scanned, label in the XML, macro page),
    Leica (two regions placed on the glass, macro photo) and an older Ventana iScan (overlapping camera tiles, label page)."""
    folder = tmp_path_factory.mktemp("vendors")
    write_philips(folder / "philips.tiff", pattern(1000, 1500, 2), 3, missing={0, 5}, label=pattern(80, 120, 3), macro=pattern(100, 300, 4))
    write_leica(folder / "leica.scn", pattern(500, 300, 5), [(pattern(768, 1024, 6), (300, 200)), (pattern(640, 512, 7), (2600, 1500))], 3)
    write_ventana(folder / "ventana.bif", pattern(1000, 1400, 8), 3, label=pattern(100, 200, 9))
    return {name: folder / file for name, file in [("philips", "philips.tiff"), ("leica", "leica.scn"), ("ventana", "ventana.bif")]}


@pytest.fixture(scope="session")
def dicoms(tmp_path_factory) -> dict[str, Path]:
    """DICOM slide folders: YCbCr JPEG with level 0 split over a concatenation; RGB JPEG placed sparsely (a tile left out) with no
    offset table; lossless JPEG 2000 with an extended offset table; uncompressed. Each has a label and an overview photo."""
    folder = tmp_path_factory.mktemp("dicom")
    variants = {"jpeg": dict(split=5), "jpeg-rgb": dict(sparse=True, offsets="none"), "j2k": dict(offsets="extended"), "raw": {}}
    for name, options in variants.items():
        write_dicom(folder / name, pattern(1000, 1300, 10), 3, syntax=name, label=pattern(60, 100, 11), overview=pattern(80, 200, 12), **options)
    return {name: folder / name for name in variants}
