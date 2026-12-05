"""Both pages: slides open and read pixel-exact, nothing leaves the device, and the view turns and mirrors consistently."""
import re

import numpy as np
import openslide
import pytest
from playwright.sync_api import Page

from conftest import ROOT, PAGES, SIZE, TILE, open_files, open_folder, pointer_at, read_level, read_tile, set_view, settle, wait_for

ALLOWED = re.compile(r"https://cdn\.jsdelivr\.net/npm/(openseadragon@5\.0\.1|geotiff@3\.0\.5|@cornerstonejs/codec-openjpeg@1\.3\.6|onnxruntime-web@1\.30\.0|jpegxr@0\.3\.0|@jsquash/jxl@1\.3\.0)/")


@pytest.mark.parametrize("name", ["ome_zlib", "pages_lzw"])
def test_tiff_tiles_are_exact(app: Page, tiffs, name):
    path, levels = tiffs[name]
    open_files(app, path)
    assert app.evaluate("[slide.width, slide.height, slide.mpp]") == [6000, 4000, pytest.approx(0.25)]
    for downsample, level in zip([1, 2, 4, 8], levels):
        columns, rows = -(-level.shape[1] // TILE), -(-level.shape[0] // TILE)
        for x, y in {(0, 0), (columns // 2, rows // 2), (columns - 1, rows - 1)}:  # the last is clipped by the slide's edge
            got = read_tile(app, downsample, x, y)
            np.testing.assert_array_equal(got[..., :3], level[y * TILE:(y + 1) * TILE, x * TILE:(x + 1) * TILE], err_msg=f"1/{downsample} tile {x},{y}")


@pytest.mark.parametrize("name", ["zstd", "webp", "jpegxl", "jpegxr", "jpeg2000"])
def test_tiff_codecs(app: Page, codec_tiffs, name):
    """Zstandard, WebP, JPEG XL, JPEG XR and JPEG 2000 tiles decode to their exact pixels."""
    path, levels = codec_tiffs[name]
    open_files(app, path)
    for downsample, level in zip([1, 2], levels):
        got = read_tile(app, downsample, 0, 0)
        np.testing.assert_array_equal(got[..., :3], level[:TILE, :TILE], err_msg=f"1/{downsample}")


def test_ycbcr_jpeg_tiles_are_converted_to_rgb(app: Page, tiffs):
    """JPEG tiles tagged YCbCr, as some SVS and other TIFFs store them, show their colours, not their raw components (which look red)."""
    path, _ = tiffs["pages_jpeg"]
    reference = openslide.OpenSlide(path)
    open_files(app, path)
    for level, downsample in enumerate([1, 2]):
        for x, y in [(0, 0), (3, 2)]:
            got = read_tile(app, downsample, x, y)[..., :3].astype(int)
            want = np.asarray(reference.read_region((x * TILE * downsample, y * TILE * downsample), level, got.shape[1::-1]))[..., :3].astype(int)
            assert np.abs(got - want).mean() < 1.5, f"1/{downsample} tile {x},{y}"  # chroma is upsampled a little differently


def assert_tiles_match_openslide(page: Page, reference: openslide.OpenSlide, tolerance: float, most: int = 12):
    """Up to `most` screen tiles per OpenSlide level, spread over it, against OpenSlide's pixels (transparent read as white).

    JPEG chroma is upsampled differently by geotiff.js and libjpeg, so colours may differ by `tolerance` on average; brightness
    still has to agree within half a level."""
    for level, ((width, height), downsample) in enumerate(zip(reference.level_dimensions, reference.level_downsamples)):
        downsample = round(downsample)
        tiles = [(x, y) for y in range(-(-height // TILE)) for x in range(-(-width // TILE))]
        for x, y in tiles[::max(1, -(-len(tiles) // most))]:
            got = read_tile(page, downsample, x, y)[..., :3].astype(int)
            want = np.asarray(reference.read_region((x * TILE * downsample, y * TILE * downsample), level, got.shape[1::-1])).astype(int)
            want = want[..., :3] * want[..., 3:] // 255 + 255 - want[..., 3:]
            difference = np.abs(got - want).mean()
            luma = np.abs((got - want) @ [0.299, 0.587, 0.114]).mean()
            assert difference <= tolerance and luma <= max(tolerance, 0.5), f"1/{downsample} tile {x},{y}: mean difference {difference:.2f}, in brightness {luma:.2f}"


@pytest.mark.parametrize("name, tolerance, scanner", [("philips", 3, "Philips TIFF"), ("leica", 3, "Leica SCN"), ("ventana", 0, "Ventana BIF")])
def test_vendor_tiffs_match_openslide(app: Page, vendor_tiffs, name, tolerance, scanner):
    """Philips, Leica and Ventana slides read as OpenSlide reads them: levels scaled, regions placed and camera tiles joined as their XML
    says, with the same label and macro photos. JPEG tiles may differ by how chroma is upsampled; Ventana's lossless ones match."""
    path = vendor_tiffs[name]
    reference = openslide.OpenSlide(path)
    open_files(app, path)
    assert app.evaluate("[slide.width, slide.height, slide.mpp]") == [*reference.dimensions, pytest.approx(float(reference.properties["openslide.mpp-x"]))]
    assert app.evaluate("slide.metadata[0][1]").startswith(scanner)
    assert sorted(app.evaluate("slide.associated.map(([name]) => name)")) == sorted(reference.associated_images)
    assert_tiles_match_openslide(app, reference, tolerance)


@pytest.mark.parametrize("name, tolerance", [("jpeg", 1), ("jpeg-rgb", 0), ("j2k", 0), ("raw", 0)])
def test_dicom_matches_openslide(app: Page, dicoms, name, tolerance):
    """A DICOM slide folder reads as OpenSlide reads it: levels from their files, frames in order or by position, concatenations
    joined, the label and overview photos, and what the files say about the scan."""
    folder = dicoms[name]
    reference = openslide.OpenSlide(folder / "level0-0.dcm")
    open_folder(app, folder)
    assert app.evaluate("[slide.width, slide.height, slide.mpp]") == [*reference.dimensions, pytest.approx(0.25)]
    assert sorted(app.evaluate("slide.associated.map(([name]) => name)")) == sorted(reference.associated_images)
    rows = dict(app.evaluate("slide.metadata"))
    assert rows["Format"].startswith("DICOM WSI") and rows["Levels"] == "3" and rows["Objective"] == "20×"
    assert rows["Scanner"] == "Synthetic Scanner 1" and rows["Scanned"] == "2024-01-02 03:04:05" and rows["Software"] == "writer 2.0"
    assert_tiles_match_openslide(app, reference, tolerance)


def test_dicom_files_picked_on_their_own(app: Page, dicoms):
    """A DICOM slide's .dcm files picked together, not as a folder, open as one slide."""
    open_files(app, *sorted(dicoms["raw"].glob("*.dcm")))
    assert app.evaluate("[slides.length, slide.width, slide.height]") == [1, 1300, 1000]


@pytest.mark.parametrize("name, tolerance", [("vms", 3), ("vmu", 0)])
def test_hamamatsu_vms_vmu_match_openslide(app: Page, hamamatsu_folders, name, tolerance):
    """A VMS or VMU slide's folder reads as OpenSlide reads it: the grid of images joined, the map as a lower level, the macro photo.
    OpenSlide shrinks VMS JPEGs while decoding them, where the pages shrink the decoded image, so lower levels may differ a little."""
    index = hamamatsu_folders[name]
    reference = openslide.OpenSlide(index)
    open_folder(app, index.parent)
    assert app.evaluate("[slide.width, slide.height, slide.mpp]") == [*reference.dimensions, pytest.approx(0.5)]
    assert sorted(app.evaluate("slide.associated.map(([name]) => name)")) == sorted(reference.associated_images)
    assert dict(app.evaluate("slide.metadata"))["Format"].startswith(f"Hamamatsu {name.upper()}")
    got = read_tile(app, 1, 1, 0)[..., :3].astype(int)
    want = np.asarray(reference.read_region((TILE, 0), 0, got.shape[1::-1]))[..., :3].astype(int)
    assert np.abs(got - want).mean() <= 0.01, "level 0 decodes as OpenSlide decodes it"
    assert_tiles_match_openslide(app, reference, tolerance)


@pytest.mark.parametrize("name", ["indexed", "scanned"])
def test_sakura_matches_openslide(app: Page, sakura, name):
    """A Sakura SVSlide database reads as OpenSlide reads it: each tile's red, green and blue JPEGs, found through the id index or
    by reading the table, from the middle focal plane, with the label, macro and thumbnail photos."""
    path = sakura[name]
    reference = openslide.OpenSlide(path)
    open_files(app, path)
    assert app.evaluate("[slide.width, slide.height, slide.mpp]") == [*reference.dimensions, pytest.approx(0.25)]
    assert sorted(app.evaluate("slide.associated.map(([name]) => name)")) == sorted(reference.associated_images)
    rows = dict(app.evaluate("slide.metadata"))
    assert rows["Format"] == "Sakura SVSlide, JPEG" and rows["Levels"] == "3" and rows["Objective"] == "20×" and rows["Original name"] == "S-1"
    assert_tiles_match_openslide(app, reference, 0)


@pytest.mark.parametrize("name", ["raw", "zstd0", "zstd1"])
def test_czi_matches_openslide(app: Page, czis, name):
    """A Zeiss CZI reads as OpenSlide reads it: each level's subblocks placed from the top-left scene, frontmost last, with the label
    and the macro, which is a CZI inside the file."""
    path = czis[name]
    reference = openslide.OpenSlide(path)
    open_files(app, path)
    assert app.evaluate("[slide.width, slide.height, slide.mpp]") == [*reference.dimensions, pytest.approx(0.25)]
    assert sorted(app.evaluate("slide.associated.map(([name]) => name)")) == sorted(reference.associated_images)
    rows = dict(app.evaluate("slide.metadata"))
    assert rows["Format"].startswith("Zeiss CZI") and rows["Levels"] == "3" and rows["Objective"] == "20×" and rows["Scanner"] == "Axioscan 7"
    assert_tiles_match_openslide(app, reference, 0)


@pytest.mark.parametrize("name, tolerance", [("j2k", 0), ("raw", 0), ("jpeg", 3)])
def test_vsi_levels(app: Page, vsis, name, tolerance):
    """An Olympus VSI folder opens as its .vsi file's slide pyramid: each stored level's ETS tiles placed from the tile origin, with
    the background where a tile was never scanned, sized and scaled as the tag tree says; the overview is the macro photo."""
    folder, levels = vsis[name]
    open_folder(app, folder)
    assert app.evaluate("[slide.width, slide.height, slide.mpp]") == [900, 700, pytest.approx(0.5)]
    assert sorted(app.evaluate("slide.associated.map(([name]) => name)")) == ["macro", "thumbnail"]
    rows = dict(app.evaluate("slide.metadata"))
    assert rows["Format"].startswith("Olympus VSI") and rows["Levels"] == "3" and rows["Objective"] == "20×"
    for level, want in enumerate(levels):
        downsample = 2 ** level
        for x in range(-(-want.shape[1] // TILE)):
            for y in range(-(-want.shape[0] // TILE)):
                got = read_tile(app, downsample, x, y)[..., :3].astype(int)
                expected = want[y * TILE:(y + 1) * TILE, x * TILE:(x + 1) * TILE].astype(int)
                assert np.abs(got - expected).mean() <= tolerance, f"1/{downsample} tile {x},{y}"


def test_vsi_file_alone_asks_for_its_folder(app: Page, vsis):
    """A .vsi file picked on its own cannot reach its ETS files, so the page says to open its folder."""
    folder, _ = vsis["jpeg"]
    app.set_input_files("#slide-file", str(folder / "V-jpeg.vsi"))
    wait_for(app, "/use Open folder on the folder holding V-jpeg.vsi/.test($('loading').textContent)")


@pytest.mark.parametrize("name", ["plain", "large"])
def test_ndpi_tiles_match_openslide(app: Page, ndpis, name):
    """Each level's screen tiles are its restart intervals decoded as OpenSlide decodes them, past 4 GB too; other focal planes are skipped."""
    path, _ = ndpis[name]
    reference = openslide.OpenSlide(path)
    open_files(app, path)
    assert app.evaluate("[slide.width, slide.height, slide.mpp]") == [*reference.dimensions, pytest.approx(0.25)]
    for level, (width, height) in enumerate(reference.level_dimensions[:4 if name == "plain" else 3]):
        columns, rows = -(-width // TILE), -(-height // TILE)
        for x, y in {(0, 0), (columns // 2, rows // 2), (columns - 1, rows - 1)}:
            got = read_tile(app, 2 ** level, x, y)
            want = np.asarray(reference.read_region((x * TILE * 2 ** level, y * TILE * 2 ** level), level, got.shape[1::-1]))
            np.testing.assert_array_equal(got[..., :3], want[..., :3], err_msg=f"1/{2 ** level} tile {x},{y}")


def test_ndpi_partial_intervals_and_subsampled_chroma(app: Page, ndpis):
    """Restart intervals cut by the slide's right and bottom edges are read too, found by their markers when the scanner did not list
    them, and 4:2:0 JPEGs decode close to the scanned pixels."""
    path, levels = ndpis["edges"]
    open_files(app, path)
    assert app.evaluate("[slide.width, slide.height]") == [2996, 2004]
    for downsample, level in zip([1, 2], levels):
        got = read_level(app, downsample)[:level.shape[0], :level.shape[1], :3].astype(int)
        assert np.abs(got - level).mean() < 2, f"1/{downsample}"


def test_ndpi_info_and_macro(app: Page, ndpis):
    """Slide info says what the scanner wrote, and the macro photo opens full size as OpenSlide reads it."""
    path, _ = ndpis["plain"]
    reference = openslide.OpenSlide(path)
    open_files(app, path)
    rows = dict(app.evaluate("slide.metadata"))
    assert rows["Format"] == "Hamamatsu NDPI, JPEG" and rows["Objective"] == "20×" and rows["Scanner"] == "Hamamatsu C13220"
    assert rows["Levels"] == "4" and rows["Software"] == "NDP.scan 3.4.0"
    app.evaluate("document.querySelector('details:not([hidden]) .associated').closest('details').open = true")
    buttons = app.locator("details:not([hidden]) .associated button")
    assert buttons.all_inner_texts() == ["macro"] == list(reference.associated_images)
    buttons.first.click()
    wait_for(app, "document.querySelector('#associated-view').open")
    assert read_canvas(app).shape[1::-1] == reference.associated_images["macro"].size


@pytest.mark.parametrize("name", ["grid", "stitched"])
def test_mrxs_matches_openslide(app: Page, mrxs, name):
    folder = mrxs[name]
    reference = openslide.OpenSlide(folder.parent / f"{folder.name}.mrxs")
    open_folder(app, folder)
    assert app.evaluate("[slide.width, slide.height]") == list(reference.dimensions)
    for level, downsample in enumerate([1, 2, 4]):
        want = np.asarray(reference.read_region((0, 0), level, reference.level_dimensions[level])).astype(int)
        want = want[..., :3] * want[..., 3:] // 255 + 255 - want[..., 3:]  # unscanned areas show the slide's white fill
        got = read_level(app, downsample)[:want.shape[0], :want.shape[1], :3]
        np.testing.assert_array_equal(got, want, err_msg=f"level {level}")


def test_mrxs_associated_images_match_openslide(app: Page, mrxs):
    """Slide info lists the label, macro and thumbnail images OpenSlide finds, each opening full size."""
    folder = mrxs["stitched"]
    reference = openslide.OpenSlide(folder.parent / f"{folder.name}.mrxs")
    open_folder(app, folder)
    app.evaluate("document.querySelector('details:not([hidden]) .associated').closest('details').open = true")
    buttons = app.locator("details:not([hidden]) .associated button")
    assert buttons.all_inner_texts() == ["label", "macro", "thumbnail"] == sorted(reference.associated_images)
    view = app.locator("#associated-view")
    for i, name in enumerate(["label", "macro", "thumbnail"]):
        buttons.nth(i).click()
        wait_for(app, "document.querySelector('#associated-view').open")
        assert view.locator("h2").inner_text() == name.capitalize()
        assert read_canvas(app).shape[1::-1] == reference.associated_images[name].size
        view.locator("button", has_text="Close").click()


def read_canvas(page: Page) -> np.ndarray:
    """RGBA of the associated image view's canvas."""
    width, height, pixels = page.evaluate("""(() => { const canvas = document.querySelector('#associated-view canvas');
        return [canvas.width, canvas.height, Array.from(canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data)]; })()""")
    return np.array(pixels, np.uint8).reshape(height, width, 4)


def test_associated_image_rotates_and_keeps_its_turn(app: Page, mrxs):
    """Rotate turns the image a quarter turn clockwise each click, and reopening it keeps the turn."""
    open_folder(app, mrxs["stitched"])
    app.evaluate("document.querySelector('details:not([hidden]) .associated').closest('details').open = true")
    label, view = app.locator("details:not([hidden]) .associated button").first, app.locator("#associated-view")
    label.click()
    wait_for(app, "document.querySelector('#associated-view').open")
    upright = read_canvas(app)
    rotate = view.locator("button", has_text="Rotate")
    for turns in range(1, 5):
        rotate.click()
        np.testing.assert_array_equal(read_canvas(app), np.rot90(upright, -turns), err_msg=f"{turns} quarter turns")
    rotate.click()
    view.locator("button", has_text="Close").click()
    label.click()
    wait_for(app, "document.querySelector('#associated-view').open")
    np.testing.assert_array_equal(read_canvas(app), np.rot90(upright, -1))


def test_navigator_draws_the_slide(app: Page, tiffs):
    """The navigator, hidden until a slide opens, draws it at its full size rather than OSD's 1 × 1 px fallback."""
    open_files(app, tiffs["ome_zlib"][0])
    wait_for(app, "viewer.navigator.world.getItemAt(0)?.getFullyLoaded()")
    app.evaluate("new Promise(requestAnimationFrame)")
    width, height, painted = app.evaluate("""(() => { const canvas = viewer.navigator.drawer.canvas;
        const alpha = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.filter((_, i) => i % 4 === 3);
        return [canvas.width, canvas.height, alpha.filter(a => a > 0).length]; })()""")
    assert (width, height) == tuple(app.evaluate("[viewer.navigator.container.clientWidth, viewer.navigator.container.clientHeight]"))
    assert painted > width * height / 2


def test_requests_stay_on_pinned_cdn(app: Page, server, tiffs, mrxs):
    """Slides never leave the device: after opening and browsing slides, every request went to this site or the pinned libraries."""
    requests = []
    app.on("request", lambda request: requests.append(request.url))
    open_files(app, tiffs["ome_zlib"][0])
    open_folder(app, mrxs["stitched"])
    app.evaluate("viewer.viewport.zoomTo(viewer.viewport.getMaxZoom(), null, true)")
    settle(app)
    outside = [url for url in requests if not url.startswith(server) and not ALLOWED.match(url) and not url.startswith(("blob:", "data:"))]
    assert not outside


@pytest.mark.parametrize("name", PAGES)
def test_csp_allows_no_other_hosts(name):
    html = (ROOT / name).read_text()
    policy = re.search(r'http-equiv="Content-Security-Policy" content="([^"]+)"', html).group(1)
    directives = dict(part.strip().split(" ", 1) for part in policy.split(";"))
    assert directives["default-src"] == "'none'"
    assert directives["form-action"] == "'none'"
    for source in directives["connect-src"].split():
        assert source in ("blob:", "data:") or ALLOWED.match(source) or source == "https://zenodo.org/api/records/", source


@pytest.mark.parametrize("rotation, flip", [(0, False), (90, False), (-30, False), (0, True), (135, True)])
def test_pointer_reads_the_pixel_under_it(app: Page, tiffs, rotation, flip):
    """At 4 screen px per slide px, the readout under the pointer names the slide px drawn there."""
    path, (image, *_) = tiffs["ome_zlib"]
    open_files(app, path)
    app.evaluate("viewer.viewport.zoomTo(viewer.viewport.imageToViewportZoom(4), null, true)")
    set_view(app, rotation, flip)
    screen = screenshot(app)
    checked = 0
    for x, y in np.random.default_rng(abs(rotation) + flip).integers([0, 0], [SIZE["width"], SIZE["height"]], (80, 2)):
        if app.evaluate("([x, y]) => [-40, 0, 40].some(dx => [-40, 0, 40].some(dy => !document.elementFromPoint(x + dx, y + dy)?.closest('.openseadragon-canvas')))", [int(x), int(y)]):
            continue  # under or near the panels or the navigator, whose shadows darken the slide
        slide_x, slide_y = pointer_at(app, int(x), int(y))
        # the readout rounds and the screen blends neighbours, so skip points near block edges or where blue wraps
        if np.ptp(image[slide_y - 2:slide_y + 3, slide_x - 2:slide_x + 3].reshape(-1, 3).astype(int), axis=0).max() > 12:
            continue
        candidates = image[slide_y - 1:slide_y + 2, slide_x - 1:slide_x + 2].reshape(-1, 3).astype(int)
        # a blend of the px around the readout lies within their range
        assert np.all(candidates.min(0) - 3 <= screen[y, x]) and np.all(screen[y, x] <= candidates.max(0) + 3), (rotation, flip, x, y, slide_x, slide_y)
        checked += 1
    assert checked >= 20


def screenshot(page: Page, view_only: bool = False) -> np.ndarray:
    """The page as RGB; view_only hides the panels and navigator drawn over the slide."""
    from io import BytesIO
    from PIL import Image
    hide = "for (const element of document.querySelectorAll('.hud, #side, .navigator')) element.style.visibility = '%s'"
    if view_only:
        page.evaluate(hide % "hidden")
    png = page.screenshot()
    if view_only:
        page.evaluate(hide % "")
    return np.asarray(Image.open(BytesIO(png)).convert("RGB")).astype(int)
