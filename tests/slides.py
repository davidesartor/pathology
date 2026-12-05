"""Synthetic TIFF and MIRAX slides with known pixels, small enough to write per test session."""
import base64
import io
import struct
from pathlib import Path

import numpy as np
import tifffile
from einops import rearrange, reduce
from jaxtyping import UInt8
from PIL import Image


def pattern(height: int, width: int, seed: int = 0) -> UInt8[np.ndarray, "H W 3"]:
    """Gradients that identify a pixel's position, plus noise blocks so misplaced tiles show."""
    y, x = np.mgrid[:height, :width]
    blocks = np.random.default_rng(seed).integers(0, 64, (height // 32 + 1, width // 32 + 1))
    noise = blocks[y // 32, x // 32]
    return np.stack([x * 191 // width + noise, y * 191 // height + noise, (x + y) % 256], axis=-1).astype(np.uint8)


def halve(image: UInt8[np.ndarray, "H W 3"]) -> UInt8[np.ndarray, "h w 3"]:
    """2x2 box downsample, as a scanner or tiff writer would store the next level."""
    height, width = image.shape[0] // 2 * 2, image.shape[1] // 2 * 2
    return reduce(image[:height, :width].astype(np.float32), "(h a) (w b) c -> h w c", "mean", a=2, b=2).round().astype(np.uint8)


def write_tiff(path: Path, image: UInt8[np.ndarray, "H W 3"], levels: int, subifds: bool, compression: str, mpp: float = 0.25,
               compressionargs: dict | None = None) -> list[np.ndarray]:
    """Tiled pyramid as OME-style SubIFDs or SVS-style further pages; returns the stored levels."""
    pyramid = [image]
    for _ in range(levels - 1):
        pyramid.append(halve(pyramid[-1]))
    resolution = (1e4 / mpp, 1e4 / mpp)
    options = dict(tile=(256, 256), photometric="rgb", compression=compression, compressionargs=compressionargs)
    with tifffile.TiffWriter(path, bigtiff=False) as tiff:
        tiff.write(pyramid[0], subifds=levels - 1 if subifds else 0, resolution=resolution, resolutionunit="CENTIMETER", **options)
        for level in pyramid[1:]:
            tiff.write(level, subfiletype=1, **options)
    return pyramid


def write_mrxs(root: Path, name: str, photo: tuple[int, int], grid: tuple[int, int], levels: int, positions: np.ndarray | None,
               overlap: int, missing: set[int] = frozenset(), seed: int = 1, gray: int | None = None,
               associated: dict[str, np.ndarray] | None = None) -> Path:
    """MIRAX slide: root/name.mrxs and root/name/{Slidedat.ini, Index.dat, Data0000.dat}, laid out as OpenSlide reads it.

    positions (Y X 2, level-0 px) go in a VIMSLIDE_POSITION_BUFFER; None leaves the nominal grid. Photos in `missing` are not scanned.
    `gray` makes every photo that flat gray instead of the pattern. `associated` (ScanDataLayer_* value -> image) are stored as JPEGs.
    """
    (photo_height, photo_width), (images_y, images_x) = photo, grid
    folder = root / name
    folder.mkdir(parents=True)
    (root / f"{name}.mrxs").write_bytes(b"")
    image = pattern(images_y * photo_height, images_x * photo_width, seed) if gray is None else np.full((images_y * photo_height, images_x * photo_width, 3), gray, np.uint8)
    photos = rearrange(image, "(y h) (x w) c -> y x h w c", h=photo_height, w=photo_width)

    data = bytearray()
    def store(blob: bytes) -> tuple[int, int]:
        data.extend(blob)
        return len(data) - len(blob), len(blob)
    def png(image: np.ndarray) -> bytes:
        path = folder / "photo.png"
        Image.fromarray(image).save(path)
        blob = path.read_bytes()
        path.unlink()
        return blob

    # level n images are 2^n x 2^n photos, each halved n times into its own quadrant, indexed by their top-left photo
    level_entries = []
    for level in range(levels):
        span = 2 ** level
        entries = []
        for y in range(0, images_y, span):
            for x in range(0, images_x, span):
                covered = [(yy, xx) for yy in range(y, min(y + span, images_y)) for xx in range(x, min(x + span, images_x))]
                if all(yy * images_x + xx in missing for yy, xx in covered):
                    continue
                canvas = np.full((photo_height, photo_width, 3), 255, np.uint8)
                for yy, xx in covered:
                    if yy * images_x + xx in missing:
                        continue
                    small = photos[yy, xx]
                    for _ in range(level):
                        small = halve(small)
                    top, left = (yy - y) * photo_height // span, (xx - x) * photo_width // span
                    canvas[top:top + small.shape[0], left:left + small.shape[1]] = small
                entries.append((y * images_x + x, *store(png(canvas)), 0))
        level_entries.append(entries)

    nonhier = []
    if positions is not None:
        records = b"".join(struct.pack("<bii", 1, int(px), int(py)) for py, px in rearrange(positions, "y x c -> (y x) c"))
        nonhier.append(("VIMSLIDE_POSITION_BUFFER", "default", *store(records), 0))
    for value, image in (associated or {}).items():
        buffer = io.BytesIO()
        Image.fromarray(image).save(buffer, "JPEG", quality=95)
        nonhier.append(("Scan data layer", value, *store(buffer.getvalue()), 0))
    (folder / "Data0000.dat").write_bytes(bytes(data))

    # Index.dat: version, slide id, then pointers to the level and non-hierarchical record tables; each record is (0, page) and
    # each page is (entry count, next page, entries)
    slide_id = "SYNTHETIC0000"
    index = bytearray(b"01.02" + slide_id.encode() + bytes(8))
    def append(*ints: int) -> int:
        index.extend(struct.pack(f"<{len(ints)}i", *ints))
        return len(index) - 4 * len(ints)
    hier_table = append(*[0] * levels)
    nonhier_table = append(*[0] * len(nonhier)) if nonhier else len(index)
    for level, entries in enumerate(level_entries):
        page = append(len(entries), 0, *[value for entry in entries for value in entry])
        struct.pack_into("<i", index, hier_table + 4 * level, append(0, page))
    for i, (_, _, offset, length, file_number) in enumerate(nonhier):
        page = append(1, 0, 0, 0, offset, length, file_number)
        struct.pack_into("<i", index, nonhier_table + 4 * i, append(0, page))
    struct.pack_into("<ii", index, 5 + len(slide_id), hier_table, nonhier_table)
    (folder / "Index.dat").write_bytes(bytes(index))

    layers: dict[str, list[str]] = {}
    for layer, value, *_ in nonhier:
        layers.setdefault(layer, []).append(value)
    lines = ["[GENERAL]", f"SLIDE_ID = {slide_id}", f"IMAGENUMBER_X = {images_x}", f"IMAGENUMBER_Y = {images_y}", "CameraImageDivisionsPerSide = 1",
             "[HIERARCHICAL]", f"HIER_COUNT = 1", "HIER_0_NAME = Slide zoom level", f"HIER_0_COUNT = {levels}",
             *[f"HIER_0_VAL_{level} = ZoomLevel_{level}\nHIER_0_VAL_{level}_SECTION = LAYER_0_LEVEL_{level}_SECTION" for level in range(levels)],
             f"NONHIER_COUNT = {len(layers)}",
             *[f"NONHIER_{i}_NAME = {layer}\nNONHIER_{i}_COUNT = {len(values)}\n" + "\n".join(f"NONHIER_{i}_VAL_{j} = {value}\nNONHIER_{i}_VAL_{j}_SECTION = NONHIER_{i}_VAL_{j}_SECTION" for j, value in enumerate(values))
               for i, (layer, values) in enumerate(layers.items())],
             "INDEXFILE = Index.dat", "[DATAFILE]", "FILE_COUNT = 1", "FILE_0 = Data0000.dat"]
    for level in range(levels):
        lines += [f"[LAYER_0_LEVEL_{level}_SECTION]", f"OVERLAP_X = {overlap if level == 0 else 0}", f"OVERLAP_Y = {overlap if level == 0 else 0}",
                  f"MICROMETER_PER_PIXEL_X = {0.25 * 2 ** level}", f"MICROMETER_PER_PIXEL_Y = {0.25 * 2 ** level}",
                  "IMAGE_FILL_COLOR_BGR = 16777215", f"DIGITIZER_WIDTH = {photo_width}", f"DIGITIZER_HEIGHT = {photo_height}",
                  "IMAGE_FORMAT = PNG", f"IMAGE_CONCAT_FACTOR = {0 if level == 0 else 1}"]
    image_type = {"ScanDataLayer_SlideBarcode": "BARCODE_IMAGE_TYPE", "ScanDataLayer_SlidePreview": "PREVIEW_IMAGE_TYPE", "ScanDataLayer_SlideThumbnail": "THUMBNAIL_IMAGE_TYPE"}
    for i, values in enumerate(layers.values()):
        for j, value in enumerate(values):
            lines += [f"[NONHIER_{i}_VAL_{j}_SECTION]", *([f"{image_type[value]} = JPEG"] if value in image_type else [])]
    (folder / "Slidedat.ini").write_text("\r\n".join(lines) + "\r\n")
    return folder


def jpeg(image: UInt8[np.ndarray, "H W 3"], restart: int = 0, subsampling: int = 0) -> bytes:
    """Baseline JPEG, with a restart marker every `restart` MCUs if given."""
    buffer = io.BytesIO()
    Image.fromarray(image).save(buffer, "JPEG", quality=90, subsampling=subsampling, **({"restart_marker_blocks": restart} if restart else {}))
    return buffer.getvalue()


def mcu_starts(blob: bytes) -> list[int]:
    """Where each restart interval's data starts: after the SOS segment, then after each RSTn marker."""
    pos = 2
    while blob[pos + 1] != 0xDA:
        pos += 2 + int.from_bytes(blob[pos + 2:pos + 4], "big")
    starts = [pos + 2 + int.from_bytes(blob[pos + 2:pos + 4], "big")]
    for i in range(starts[0], len(blob) - 1):
        if blob[i] == 0xFF and 0xD0 <= blob[i + 1] <= 0xD7:
            starts.append(i + 2)
    return starts


def write_ndpi(path: Path, image: UInt8[np.ndarray, "H W 3"], levels: int, restart_width: int = 400, subsampling: int = 0,
               mpp: float = 0.25, macro: np.ndarray | None = None, focal_plane: bool = False, base: int = 0,
               list_starts: bool = True) -> list[np.ndarray]:
    """Hamamatsu NDPI as OpenSlide reads it: classic TIFF with 8-byte next-IFD offsets and a 4-byte high word per entry after each IFD.

    Each level is one JPEG strip with restart intervals about `restart_width` px wide, listed in an McuStarts tag, except the last,
    which has none; without `list_starts` the tag is left out and readers find the restart markers themselves. `focal_plane` adds level 1 again at another focal plane, inverted, which readers must skip; `macro` is the
    slide's photo. Pages start `base` bytes in (a sparse gap), so a base past 4 GB puts every offset there. Returns the stored levels.
    """
    pyramid = [image]
    for _ in range(levels - 1):
        pyramid.append(halve(pyramid[-1]))
    mcu = 16 if subsampling == 2 else 8
    pages = []
    for i, level in enumerate(pyramid):
        across = -(-level.shape[1] // mcu)
        divisors = [d for d in range(1, across + 1) if across % d == 0]
        restart = 0 if i == levels - 1 else min(divisors, key=lambda d: abs(d * mcu - restart_width))
        pages.append((level, jpeg(level, restart, subsampling), restart, 20.0 / 2 ** i, 0, mpp * 2 ** i))
    if focal_plane:
        pages.append((pyramid[1], jpeg(255 - pyramid[1], pages[1][2], subsampling), pages[1][2], 10.0, 1000, mpp * 2))
    if macro is not None:
        pages.append((macro, jpeg(macro), 0, -1.0, 0, 40.0))

    kinds = {2: "s", 3: "H", 4: "I", 5: "I", 9: "i", 11: "f"}
    with open(path, "wb") as file:
        file.write(b"II" + struct.pack("<HQ", 42, 0) + bytes(4))
        file.seek(max(base, 16))
        previous = 4  # where the 8-byte offset to the next IFD goes
        for level, blob, restart, lens, z, level_mpp in pages:
            strip = file.tell()
            file.write(blob)
            height, width = level.shape[:2]
            resolution = [round(1e4 / level_mpp * 1000), 1000]
            entries = [(256, 4, [width]), (257, 4, [height]), (258, 3, [8, 8, 8]), (259, 3, [7]), (262, 3, [6]),
                       (271, 2, b"Hamamatsu\0"), (272, 2, b"C13220\0"), (273, 4, [strip]), (277, 3, [3]), (278, 4, [height]),
                       (279, 4, [len(blob)]), (282, 5, resolution), (283, 5, resolution), (296, 3, [3]), (305, 2, b"NDP.scan 3.4.0\0"),
                       (306, 2, b"2026:01:02 03:04:05\0"), (65420, 4, [1]), (65421, 11, [lens]), (65422, 9, [0]), (65423, 9, [0]),
                       (65424, 9, [z]), (65427, 2, b"SYNTHETIC\0")]
            if restart and list_starts:
                entries.append((65426, 4, mcu_starts(blob)))
            ifd, high = bytearray(struct.pack("<H", len(entries))), bytearray()
            for tag, kind, values in sorted(entries):
                data = values if kind == 2 else struct.pack(f"<{len(values)}{kinds[kind]}", *[v & 0xFFFFFFFF if tag == 273 else v for v in values])
                if len(data) <= 4 and kind != 2:  # inline; ASCII never is in NDPI
                    value, word = data.ljust(4, b"\0"), strip >> 32 if tag == 273 else 0
                else:
                    offset = file.tell()
                    file.write(data)
                    value, word = struct.pack("<I", offset & 0xFFFFFFFF), offset >> 32
                ifd += struct.pack("<HHI", tag, kind, len(values) // 2 if kind == 5 else len(values)) + value
                high += struct.pack("<I", word)
            here = file.tell()
            file.write(ifd + struct.pack("<Q", 0) + high)
            file.seek(previous)
            file.write(struct.pack("<Q", here))
            previous = here + 2 + 12 * len(entries)
            file.seek(0, 2)
    return pyramid


def pad(image: np.ndarray, multiple: int) -> np.ndarray:
    """White below and right, to whole tiles."""
    height, width = -(-image.shape[0] // multiple) * multiple, -(-image.shape[1] // multiple) * multiple
    out = np.full((height, width, 3), 255, np.uint8)
    out[:image.shape[0], :image.shape[1]] = image
    return out


def write_philips(path: Path, image: UInt8[np.ndarray, "H W 3"], levels: int, missing: set[int] = frozenset(), mpp: float = 0.25,
                  label: np.ndarray | None = None, macro: np.ndarray | None = None) -> list[np.ndarray]:
    """Philips TIFF: tiled JPEG levels padded to whole tiles, whose scale is given by pixel spacings in the first page's XML.

    Level-0 tiles in `missing` (row-major indices) are left out (byte count 0). The label is base64 JPEG in the XML; the macro a
    page described "Macro". Returns the stored levels, unpadded.
    """
    pyramid = [image]
    for _ in range(levels - 1):
        pyramid.append(halve(pyramid[-1]))
    def attribute(name: str, value: str) -> str:
        return f'<Attribute Name="{name}" PMSVR="IString">{value}</Attribute>'
    representations = "".join(f'<DataObject ObjectType="PixelDataRepresentation">{attribute("DICOM_PIXEL_SPACING", f"&quot;{mpp * 2 ** i / 1e3:g}&quot; &quot;{mpp * 2 ** i / 1e3:g}&quot;")}'
                               f'{attribute("PIIM_PIXEL_DATA_REPRESENTATION_NUMBER", str(i))}</DataObject>' for i in range(levels))
    scanned = (f'<DataObject ObjectType="DPScannedImage">{attribute("PIM_DP_IMAGE_TYPE", "WSI")}'
               f'{attribute("DICOM_PIXEL_SPACING", f"&quot;{mpp / 1e3:g}&quot; &quot;{mpp / 1e3:g}&quot;")}'
               f'<Attribute Name="PIIM_PIXEL_DATA_REPRESENTATION_SEQUENCE" PMSVR="IDataObjectArray"><Array>{representations}</Array></Attribute></DataObject>')
    if label is not None:
        scanned += (f'<DataObject ObjectType="DPScannedImage">{attribute("PIM_DP_IMAGE_TYPE", "LABELIMAGE")}'
                    f'{attribute("PIM_DP_IMAGE_DATA", base64.b64encode(jpeg(label)).decode())}</DataObject>')
    xml = (f'<?xml version="1.0" encoding="UTF-8" ?><DataObject ObjectType="DPUfsImport">{attribute("DICOM_MANUFACTURER", "PHILIPS")}'
           f'{attribute("DICOM_ACQUISITION_DATETIME", "20260102030405.000000")}'
           f'<Attribute Name="PIM_DP_SCANNED_IMAGES" PMSVR="IDataObjectArray"><Array>{scanned}</Array></Attribute></DataObject>')
    options = dict(tile=(256, 256), photometric="rgb", compression="jpeg", compressionargs={"level": 95}, metadata=None)
    with tifffile.TiffWriter(path, bigtiff=True) as tiff:
        for i, level in enumerate(pyramid):
            tiff.write(pad(level, 256), subfiletype=1 if i else 0, software="Philips DP v1.0", description=xml if i == 0 else f"level={i}", **options)
        if macro is not None:
            tiff.write(macro, photometric="rgb", compression="jpeg", description="Macro", metadata=None, software="Philips DP v1.0")
    if missing:
        with tifffile.TiffFile(path) as tiff:
            page = tiff.pages[0]
            counts, offsets = page.tags["TileByteCounts"], page.tags["TileOffsets"]
        with open(path, "r+b") as file:
            for tag in (counts, offsets):
                size = {4: 4, 16: 8}[int(tag.dtype)]  # LONG or LONG8
                for i in missing:
                    file.seek(tag.valueoffset + size * i)
                    file.write(bytes(size))
    return pyramid


def write_leica(path: Path, macro: np.ndarray, regions: list[tuple[np.ndarray, tuple[int, int]]], levels: int, nm_per_pixel: int = 500,
                glass: tuple[int, int] = (5000, 3000)) -> None:
    """Leica SCN: a glass of `glass` (height, width) level-0 px, its macro photo, and scanned regions placed at (y, x) px.

    Each image is a tiled JPEG pyramid of its own; the first page's XML says where each region sits on the glass, in nm.
    """
    pages, images_xml = [], []
    def add_image(image: np.ndarray, count: int, view: tuple[int, int, int, int], objective: str):
        dims = []
        for r in range(count):
            dims.append(f'<dimension sizeX="{image.shape[1]}" sizeY="{image.shape[0]}" r="{r}" ifd="{len(pages)}" />')
            pages.append(image)
            image = halve(image)
        size_x, size_y, offset_x, offset_y = view
        images_xml.append(f'<image><creationDate>2026-01-02T03:04:05Z</creationDate><device model="Leica SCN400;Leica SCN" version="1" />'
                          f'<pixels sizeX="{pages[-count].shape[1]}" sizeY="{pages[-count].shape[0]}">{"".join(dims)}</pixels>'
                          f'<view sizeX="{size_x}" sizeY="{size_y}" offsetX="{offset_x}" offsetY="{offset_y}" spacingZ="0" />'
                          f'<scanSettings><objectiveSettings><objective>{objective}</objective></objectiveSettings>'
                          f'<illuminationSettings><numericalAperture>0.4</numericalAperture><illuminationSource>brightfield</illuminationSource>'
                          f'</illuminationSettings></scanSettings></image>')
    across, down = glass[1] * nm_per_pixel, glass[0] * nm_per_pixel
    add_image(macro, 2, (across, down, 0, 0), "0.6")
    for image, (y, x) in regions:
        add_image(image, levels, (image.shape[1] * nm_per_pixel, image.shape[0] * nm_per_pixel, x * nm_per_pixel, y * nm_per_pixel), "20")
    xml = (f'<?xml version="1.0"?><scn xmlns="http://www.leica-microsystems.com/scn/2010/10/01">'
           f'<collection name="synthetic" sizeX="{across}" sizeY="{down}"><barcode>U1lOVEhFVElD</barcode>{"".join(images_xml)}</collection></scn>')
    with tifffile.TiffWriter(path, bigtiff=True) as tiff:
        for i, page in enumerate(pages):
            tiff.write(page, tile=(256, 256), photometric="rgb", compression="jpeg", compressionargs={"level": 95}, metadata=None,
                       description=xml if i == 0 else None, resolution=(1e7 / nm_per_pixel, 1e7 / nm_per_pixel), resolutionunit="CENTIMETER")


def write_ventana(path: Path, image: UInt8[np.ndarray, "H W 3"], levels: int, tile: int = 256, overlap: int = 16,
                  label: np.ndarray | None = None) -> tuple[int, int]:
    """Ventana BIF as older iScan scanners write it: camera tiles `overlap` px into their right and upper neighbours, stored as
    abutting TIFF tiles (lossless, so overlaps agree), joined by the level-0 page's XML. Level n tiles hold 2^n x 2^n camera tiles,
    each shrunk. Returns the level-0 size in tiles (down, across).
    """
    advance = tile - overlap
    across, down = (image.shape[1] - tile) // advance + 1, (image.shape[0] - tile) // advance + 1
    cameras = [[image[r * advance:r * advance + tile, c * advance:c * advance + tile] for c in range(across)] for r in range(down)]
    number = {}  # (col, row) -> tile number: from the bottom row up, left to right, then right to left
    for n in range(across * down):
        col, row = n % across, n // across
        if row % 2:
            col = across - col - 1
        number[(col, down - row - 1)] = n + 1
    joints = [f'<TileJointInfo FlagJoined="1" Confidence="100" Direction="RIGHT" Tile1="{number[(c, r)]}" Tile2="{number[(c + 1, r)]}" OverlapX="{overlap}" OverlapY="0"/>'
              for r in range(down) for c in range(across - 1)]
    joints += [f'<TileJointInfo FlagJoined="1" Confidence="100" Direction="UP" Tile1="{number[(c, r)]}" Tile2="{number[(c, r - 1)]}" OverlapX="0" OverlapY="{overlap}"/>'
               for r in range(1, down) for c in range(across)]
    encode = (f'<?xml version="1.0" encoding="utf-8" ?><EncodeInfo Ver="2"><SlideStitchInfo><ImageInfo AOIScanned="1" AOIIndex="0" '
              f'NumRows="{down}" NumCols="{across}" Width="{tile}" Height="{tile}" Pos-X="0" Pos-Y="0">{"".join(joints)}</ImageInfo>'
              f'</SlideStitchInfo><AoiOrigin><AOI0 OriginX="0" OriginY="0"/></AoiOrigin></EncodeInfo>')
    iscan = ('<?xml version="1.0" encoding="utf-8" ?><Metadata><iScan Mode="brightfield" Magnification="40" ScanRes="0.25" '
             'ScannerModel="VENTANA iScan HT" UnitNumber="1"/></Metadata>')
    with tifffile.TiffWriter(path, bigtiff=True) as tiff:
        if label is not None:
            tiff.write(label, photometric="rgb", description="Label Image", metadata=None, extratags=[(700, 1, None, iscan.encode(), True)])
        for level in range(levels):
            span = 2 ** level
            stored = np.zeros((-(-down // span) * tile, -(-across // span) * tile, 3), np.uint8)
            for r in range(down):
                for c in range(across):
                    small = cameras[r][c]
                    for _ in range(level):
                        small = halve(small)
                    y, x = r // span * tile + r % span * small.shape[0], c // span * tile + c % span * small.shape[1]
                    stored[y:y + small.shape[0], x:x + small.shape[1]] = small
            extratags = [(700, 1, None, (encode if level == 0 else iscan).encode(), True)] if level == 0 or label is None else []
            tiff.write(stored, tile=(tile, tile), photometric="rgb", compression="zlib", metadata=None,
                       description=f"level={level} mag={40 / span:g} quality=95", extratags=extratags)
    return down, across


def write_dicom(folder: Path, image: UInt8[np.ndarray, "H W 3"], levels: int, tile: int = 256, syntax: str = "jpeg", sparse: bool = False,
                offsets: str = "basic", split: int = 0, label: np.ndarray | None = None, overview: np.ndarray | None = None) -> list[np.ndarray]:
    """A DICOM whole-slide image: one file per level, of tile-sized frames padded white. `syntax` is jpeg (YCbCr 4:2:2), jpeg-rgb (RGB
    samples, no colour transform), j2k or raw; `sparse` places each frame by its position and leaves out the first frame of every
    level; `offsets` is the compressed frames' table: basic, extended or none; `split` > 0 puts level 0 in a concatenation of files of
    that many frames. Returns the levels."""
    import pydicom
    from pydicom.dataset import Dataset, FileMetaDataset
    from pydicom.encaps import encapsulate, encapsulate_extended
    from pydicom.uid import generate_uid, ExplicitVRLittleEndian, JPEGBaseline8Bit, JPEG2000Lossless

    folder.mkdir(parents=True, exist_ok=True)
    series, study, frame_of_reference = generate_uid(), generate_uid(), generate_uid()
    wsi = "1.2.840.10008.5.1.4.1.1.77.1.6"

    def encode(frame: np.ndarray, kind: str) -> bytes:
        buffer = io.BytesIO()
        if kind == "j2k":
            Image.fromarray(frame).save(buffer, "JPEG2000", irreversible=False, mct=1, no_jp2=True)
            return buffer.getvalue()
        if kind == "jpeg-rgb":
            Image.fromarray(frame).save(buffer, "JPEG", quality=95, subsampling=0, keep_rgb=True)
            return buffer.getvalue()
        Image.fromarray(frame).save(buffer, "JPEG", quality=95, subsampling=1)
        return buffer.getvalue()

    def dataset(flavor: str, picture: np.ndarray, frame_size: int, kind: str, number: int) -> list[Dataset]:
        height, width = picture.shape[:2]
        padded = pad(picture, frame_size)
        across, down = padded.shape[1] // frame_size, padded.shape[0] // frame_size
        frames = [padded[y * frame_size:(y + 1) * frame_size, x * frame_size:(x + 1) * frame_size] for y in range(down) for x in range(across)]
        positions = [(x * frame_size + 1, y * frame_size + 1) for y in range(down) for x in range(across)]
        if sparse and flavor == "VOLUME" and len(frames) > 1:
            frames, positions = frames[1:][::-1], positions[1:][::-1]
        parts = [range(i, min(len(frames), i + split)) for i in range(0, len(frames), split)] if split and number == 0 else [range(len(frames))]
        concatenation = generate_uid()
        out = []
        for part_number, part in enumerate(parts, 1):
            meta = FileMetaDataset()
            meta.MediaStorageSOPClassUID = wsi
            meta.MediaStorageSOPInstanceUID = generate_uid()
            meta.TransferSyntaxUID = {"raw": ExplicitVRLittleEndian, "j2k": JPEG2000Lossless}.get(kind, JPEGBaseline8Bit)
            ds = Dataset()
            ds.file_meta = meta
            ds.SOPClassUID, ds.SOPInstanceUID = wsi, meta.MediaStorageSOPInstanceUID
            ds.StudyInstanceUID, ds.SeriesInstanceUID, ds.FrameOfReferenceUID = study, series, frame_of_reference
            ds.Modality, ds.InstanceNumber = "SM", number * 100 + part_number
            ds.ImageType = ["ORIGINAL" if number == 0 else "DERIVED", "PRIMARY", flavor, "NONE" if number == 0 else "RESAMPLED"]
            ds.Manufacturer, ds.ManufacturerModelName, ds.SoftwareVersions = "Synthetic", "Scanner 1", "writer 2.0"
            ds.AcquisitionDateTime = "20240102030405"
            ds.ContainerIdentifier = "slide-7"
            ds.BarcodeValue = "BC-1"
            ds.Rows = ds.Columns = frame_size
            ds.TotalPixelMatrixColumns, ds.TotalPixelMatrixRows = width, height
            ds.NumberOfFrames = len(part)
            ds.SamplesPerPixel, ds.BitsAllocated, ds.BitsStored, ds.HighBit, ds.PixelRepresentation = 3, 8, 8, 7, 0
            ds.PlanarConfiguration = 0
            ds.PhotometricInterpretation = {"raw": "RGB", "jpeg-rgb": "RGB", "j2k": "YBR_RCT"}.get(kind, "YBR_FULL_422")
            ds.DimensionOrganizationType = "TILED_SPARSE" if sparse and flavor == "VOLUME" else "TILED_FULL"
            ds.TotalPixelMatrixFocalPlanes = 1
            ds.NumberOfOpticalPaths = 1
            optical = Dataset()
            optical.OpticalPathIdentifier = "1"
            optical.ObjectiveLensPower = 20
            ds.OpticalPathSequence = [optical]
            measures = Dataset()
            spacing = 0.00025 * picture_scale[flavor]
            measures.PixelSpacing = [spacing, spacing]
            measures.SliceThickness = 0.001
            shared = Dataset()
            shared.PixelMeasuresSequence = [measures]
            ds.SharedFunctionalGroupsSequence = [shared]
            if len(parts) > 1:
                ds.ConcatenationUID = concatenation
                ds.InConcatenationNumber = part_number
                ds.InConcatenationTotalNumber = len(parts)
                ds.ConcatenationFrameOffsetNumber = part.start
                ds.SOPInstanceUIDOfConcatenationSource = generate_uid()
            if ds.DimensionOrganizationType == "TILED_SPARSE":
                per_frame = []
                for i in part:
                    position = Dataset()
                    position.ColumnPositionInTotalImagePixelMatrix, position.RowPositionInTotalImagePixelMatrix = positions[i]
                    position.XOffsetInSlideCoordinateSystem = position.YOffsetInSlideCoordinateSystem = 0
                    position.ZOffsetInSlideCoordinateSystem = 0
                    item = Dataset()
                    item.PlanePositionSlideSequence = [position]
                    per_frame.append(item)
                ds.PerFrameFunctionalGroupsSequence = per_frame
            if kind == "raw":
                ds.PixelData = np.stack([frames[i] for i in part]).tobytes()
            else:
                encoded = [encode(frames[i], kind) for i in part]
                if offsets == "extended":
                    ds.PixelData, ds.ExtendedOffsetTable, ds.ExtendedOffsetTableLengths = encapsulate_extended(encoded)
                else:
                    ds.PixelData = encapsulate(encoded, has_bot=offsets == "basic")
                ds["PixelData"].VR = "OB"
                ds["PixelData"].is_undefined_length = True
            out.append(ds)
        return out

    pyramid = [image]
    for _ in range(levels - 1):
        pyramid.append(halve(pyramid[-1]))
    picture_scale = {"VOLUME": 1, "LABEL": 1, "OVERVIEW": 1}
    files = []
    for number, level in enumerate(pyramid):
        picture_scale["VOLUME"] = 2 ** number
        files += [(f"level{number}-{i}.dcm", ds) for i, ds in enumerate(dataset("VOLUME", level, tile, syntax, number))]
    picture_scale["VOLUME"] = 1
    for flavor, picture in [("LABEL", label), ("OVERVIEW", overview)]:
        if picture is not None:
            files += [(f"{flavor.lower()}.dcm", ds) for ds in dataset(flavor, picture, max(picture.shape[:2]), "raw" if flavor == "LABEL" else "jpeg", 9)]
    for name, ds in files:
        ds.save_as(folder / name, enforce_file_format=True)
    return pyramid


def write_vms(folder: Path, image: UInt8[np.ndarray, "H W 3"], splits: tuple[list[int], list[int]], restart: int = 8, mpp: float = 0.5,
              optimisation: bool = True, macro: np.ndarray | None = None) -> np.ndarray:
    """Hamamatsu VMS: the image cut at `splits` (x, y) into a grid of baseline JPEGs with a restart marker every `restart` 8 px MCUs,
    whose widths must all be whole intervals, a map JPEG at 1/4, an optimisation file listing where each row of intervals starts, and
    a macro photo. Returns the map's pixels."""
    folder.mkdir(parents=True, exist_ok=True)
    xs, ys = [0, *splits[0], image.shape[1]], [0, *splits[1], image.shape[0]]
    lines = ["[Virtual Microscope Specimen]", "NoLayers=1", f"NoJpegColumns={len(xs) - 1}", f"NoJpegRows={len(ys) - 1}"]
    opt = bytearray()
    for row in range(len(ys) - 1):
        for column in range(len(xs) - 1):
            piece = image[ys[row]:ys[row + 1], xs[column]:xs[column + 1]]
            blob = jpeg(piece, restart)
            name = "slide.jpg" if row == column == 0 else f"slide({column},{row}).jpg"
            (folder / name).write_bytes(blob)
            lines.append(f"ImageFile{'' if row == column == 0 else f'({column},{row})'}={name}")
            starts, across = mcu_starts(blob), piece.shape[1] // (8 * restart)
            for start in starts[::across]:
                opt += struct.pack("<Q", start).ljust(40, b"\0")
    small = halve(halve(image))
    across = -(-small.shape[1] // 8)
    (folder / "slide_map2.jpg").write_bytes(jpeg(small, max(d for d in range(1, 9) if across % d == 0)))  # OpenSlide wants restart markers here too
    lines += ["MapFile=slide_map2.jpg", "SourceLens=20.000000", f"PhysicalWidth={round(image.shape[1] * mpp * 1000)}",
              f"PhysicalHeight={round(image.shape[0] * mpp * 1000)}", "Reference=synthetic"]
    if optimisation:
        (folder / "slide.opt").write_bytes(bytes(opt))
        lines.append("OptimisationFile=slide.opt")
    if macro is not None:
        (folder / "slide_macro.jpg").write_bytes(jpeg(macro))
        lines.append("MacroImage=slide_macro.jpg")
    (folder / "slide.vms").write_text("\r\n".join(lines) + "\r\n")
    return small


def write_vmu(folder: Path, image: UInt8[np.ndarray, "H W 3"], column_width: int = 32, mpp: float = 0.5) -> np.ndarray:
    """Hamamatsu VMU: NGR images of 12-bit RGB (the 8-bit pixels shifted up, with noise in the low bits) stored in columns
    `column_width` px wide, full size and a map at 1/4. Returns the map's pixels."""
    folder.mkdir(parents=True, exist_ok=True)

    def ngr(path: Path, pixels: np.ndarray) -> None:
        height, width = pixels.shape[:2]
        assert width % column_width == 0
        samples = (pixels.astype(np.uint16) << 4) | (np.arange(pixels.size, dtype=np.uint16).reshape(pixels.shape) % 16)
        columns = rearrange(samples, "h (n w) c -> n h w c", w=column_width)
        header = b"GN" + bytes(2) + struct.pack("<iii", width, height, column_width) + bytes(8) + struct.pack("<i", 32)
        path.write_bytes(header.ljust(32, b"\0") + columns.astype("<u2").tobytes())

    ngr(folder / "slide.ngr", image)
    small = halve(halve(image))
    ngr(folder / "slide_map.ngr", small)
    lines = ["[Uncompressed Virtual Microscope Specimen]", "NoLayers=1", "ImageFile=slide.ngr", "MapFile=slide_map.ngr", "BitsPerPixel=36",
             "PixelOrder=RGB", "SourceLens=40.000000", f"PhysicalWidth={round(image.shape[1] * mpp * 1000)}", f"PhysicalHeight={round(image.shape[0] * mpp * 1000)}"]
    (folder / "slide.vmu").write_text("\r\n".join(lines) + "\r\n")
    return small


def write_sakura(path: Path, image: UInt8[np.ndarray, "H W 3"], levels: int, tile: int = 256, page_size: int = 1024, index: bool = True,
                 focal_planes: int = 1, missing: set[tuple[int, int]] = frozenset(), mpp: float = 0.25, label: np.ndarray | None = None,
                 macro: np.ndarray | None = None, thumbnail: np.ndarray | None = None) -> list[np.ndarray]:
    """Sakura SVSlide: an SQLite database whose tile table holds each tile as gray JPEGs of red, green and blue under ids
    "T;x|y;downsample;colour;plane", padded white; level 0 tiles (column, row) in `missing` are left out. Small pages put the JPEGs
    on overflow pages; without `index` the tile table has no index on id. Other focal planes hold the image inverted. Returns the levels."""
    import sqlite3

    pyramid = [image]
    for _ in range(levels - 1):
        pyramid.append(halve(pyramid[-1]))
    path.unlink(missing_ok=True)
    db = sqlite3.connect(path)
    db.execute(f"PRAGMA page_size = {page_size}")
    db.execute('CREATE TABLE "DataManagerSQLiteConfigXPO" ("OID" INTEGER PRIMARY KEY AUTOINCREMENT, "TableName" NVARCHAR(100))')
    db.execute("INSERT INTO DataManagerSQLiteConfigXPO (TableName) VALUES ('SVGigaPixelImage_Tiles')")
    db.execute(f'CREATE TABLE "SVGigaPixelImage_Tiles" ("id" TEXT{" PRIMARY KEY" if index else ""}, "data" BLOB)')
    rows = [("++MagicBytes", b"SVGigaPixelImage"), ("++VersionBytes", b"1.0.0"),
            ("Header", struct.pack("<IIII", tile, image.shape[1], image.shape[0], 0) + struct.pack("<I", focal_planes) + bytes(12))]
    middle = focal_planes // 2 + focal_planes % 2 - 1
    for level, (pixels, downsample) in enumerate(zip(pyramid, [2 ** i for i in range(levels)])):
        padded = pad(pixels, tile)
        for row in range(padded.shape[0] // tile):
            for column in range(padded.shape[1] // tile):
                if level == 0 and (column, row) in missing:
                    continue
                piece = padded[row * tile:(row + 1) * tile, column * tile:(column + 1) * tile]
                for plane in range(focal_planes):
                    for colour in range(3):
                        channel = piece[..., colour] if plane == middle else 255 - piece[..., colour]
                        buffer = io.BytesIO()
                        Image.fromarray(np.ascontiguousarray(channel)).save(buffer, "JPEG", quality=95)
                        rows.append((f"T;{column * tile * downsample}|{row * tile * downsample};{downsample};{colour};{plane}", buffer.getvalue()))
    db.executemany('INSERT INTO "SVGigaPixelImage_Tiles" VALUES (?, ?)', rows[::-1])  # rowids not in id order
    db.execute('CREATE TABLE "SVScannedImageDataXPO" ("OID" INTEGER PRIMARY KEY AUTOINCREMENT, "Image" BLOB)')
    db.execute('CREATE TABLE "SVSlideDataXPO" ("OID" INTEGER PRIMARY KEY AUTOINCREMENT, "SlideId" NVARCHAR(100), "Date" NVARCHAR(100), '
               '"Description" NVARCHAR(100), "Creator" NVARCHAR(100), "DiagnosisCode" NVARCHAR(100), "Keywords" NVARCHAR(100), '
               '"m_labelScan" INT, "m_overviewScan" INT)')
    db.execute('CREATE TABLE "SVHRScanDataXPO" ("OID" INTEGER PRIMARY KEY AUTOINCREMENT, "ParentSlide" INT, "ScanId" NVARCHAR(100), '
               '"Date" NVARCHAR(100), "Name" NVARCHAR(100), "Description" NVARCHAR(100), "ResolutionMmPerPix" DOUBLE, '
               '"NominalLensMagnification" DOUBLE, "FocussingMethod" NVARCHAR(100), "ThumbnailImage" BLOB)')
    photo = lambda picture: None if picture is None else jpeg(picture)
    db.execute("INSERT INTO SVScannedImageDataXPO (Image) VALUES (?)", (photo(label),))
    db.execute("INSERT INTO SVScannedImageDataXPO (Image) VALUES (?)", (photo(macro),))
    db.execute("INSERT INTO SVSlideDataXPO (SlideId, Date, Description, Creator, DiagnosisCode, Keywords, m_labelScan, m_overviewScan) "
               "VALUES ('S-1', '2024-01-02 03:04:05', '', 'me', '', '', ?, ?)", (1 if label is not None else None, 2 if macro is not None else None))
    db.execute("INSERT INTO SVHRScanDataXPO (ParentSlide, ScanId, Date, Name, Description, ResolutionMmPerPix, NominalLensMagnification, "
               "FocussingMethod, ThumbnailImage) VALUES (1, 'scan-1', '', '', '', ?, 20.0, '', ?)", (mpp / 1000, photo(thumbnail)))
    db.commit()
    db.close()
    return pyramid


def write_czi(path: Path, scenes: list[tuple[UInt8[np.ndarray, "H W 3"], tuple[int, int]]], levels: int, tile: int = 256,
              compression: str = "zstd1", overlap: int = 0, mpp: float = 0.25, label: np.ndarray | None = None,
              macro: np.ndarray | None = None) -> None:
    """Zeiss CZI: each scene (image, slide position of its top-left px, which may be negative) cut into BGR tiles that overlap by
    `overlap` px, later tiles drawn over earlier ones, with each pyramid level's tiles listed as subblocks downsampled by 2 ** level.
    `compression` is "raw", "zstd0" or "zstd1" (with a 3-byte header). The label is a JPG attachment, the macro a CZI of its own."""
    import imagecodecs

    def segment(name: str, data: bytes) -> bytes:
        used = len(data)
        data += bytes(-len(data) % 32)
        return name.encode().ljust(16, b"\0") + struct.pack("<qq", len(data), used) + data

    def entry(pixels: np.ndarray, x: int, y: int, downsample: int, scene: int, m: int, codec: int, position: int) -> bytes:
        height, width = pixels.shape[:2]
        dims = [(b"X", x, width * downsample, width), (b"Y", y, height * downsample, height), (b"C", 0, 1, 1), (b"S", scene, 1, 1), (b"M", m, 1, 1)]
        return (b"DV" + struct.pack("<iqiibx4si", 3, position, 0, codec, 2 if downsample > 1 else 0, bytes(4), len(dims))
                + b"".join(name.ljust(4, b"\0") + struct.pack("<iifi", start, size, float(start), stored) for name, start, size, stored in dims))

    def encode(pixels: np.ndarray, how: str) -> tuple[int, bytes]:
        raw = np.ascontiguousarray(pixels[..., ::-1]).tobytes()
        if how == "raw":
            return 0, raw
        if how == "zstd0":
            return 5, imagecodecs.zstd_encode(raw)
        return 6, bytes([3, 1, 0]) + imagecodecs.zstd_encode(raw)

    def czi(tiles: list[tuple[np.ndarray, int, int, int, int, int]], how: str, xml: str, attachments: list[tuple[str, str, bytes]]) -> bytes:
        """tiles: (pixels, x, y, downsample, scene, m); attachments: (name, type, data). An embedded CZI counts positions from its start."""
        out = bytearray(segment("ZISRAWFILE", bytes(512)))
        entries = []
        for pixels, x, y, downsample, scene, m in tiles:
            codec, data = encode(pixels, how)
            dv = entry(pixels, x, y, downsample, scene, m, codec, len(out))
            head = struct.pack("<iiq", 0, 0, len(data)) + dv
            out += segment("ZISRAWSUBBLOCK", head.ljust(max(256, len(head)), b"\0") + data)
            entries.append(dv)
        metadata_at = len(out)
        xml_bytes = xml.encode()
        out += segment("ZISRAWMETADATA", struct.pack("<ii", len(xml_bytes), 0).ljust(256, b"\0") + xml_bytes)
        attachment_entries = []
        for name, kind, data in attachments:
            a1 = b"A1" + bytes(10) + struct.pack("<qi", len(out), 0) + bytes(16) + kind.encode().ljust(8, b"\0") + name.encode().ljust(80, b"\0")
            out += segment("ZISRAWATTACH", (struct.pack("<i", len(data)) + bytes(12) + a1).ljust(256, b"\0") + data)
            attachment_entries.append(a1)
        attachments_at = len(out) if attachments else 0
        if attachments:
            out += segment("ZISRAWATTDIR", struct.pack("<i", len(attachments)).ljust(256, b"\0") + b"".join(attachment_entries))
        directory_at = len(out)
        out += segment("ZISRAWDIRECTORY", struct.pack("<i", len(entries)).ljust(128, b"\0") + b"".join(entries))
        header = struct.pack("<iiii16s16siqqiq", 1, 0, 0, 0, bytes(16), bytes(16), 0, directory_at, metadata_at, 0, attachments_at)
        out[32:32 + len(header)] = header
        return bytes(out)

    tiles = []
    left = min(x for _, (x, _) in scenes)
    top = min(y for _, (_, y) in scenes)
    width = max(x + image.shape[1] for image, (x, _) in scenes) - left
    height = max(y + image.shape[0] for image, (_, y) in scenes) - top
    m = 0
    for scene, (image, (x0, y0)) in enumerate(scenes):
        pixels = image
        for level in range(levels):
            downsample = 2 ** level
            step = tile - (overlap if level == 0 else 0)
            for y in range(0, pixels.shape[0], step):
                for x in range(0, pixels.shape[1], step):
                    piece = pixels[y:y + tile, x:x + tile]
                    tiles.append((piece, x0 + x * downsample, y0 + y * downsample, downsample, scene, m))
                    m += 1
            pixels = halve(pixels)
    xml = f"""<ImageDocument><Metadata>
<Information><Image><SizeX>{width}</SizeX><SizeY>{height}</SizeY><SizeC>1</SizeC><SizeS>{len(scenes)}</SizeS>
<ObjectiveSettings><ObjectiveRef Id="Objective:1"/></ObjectiveSettings></Image>
<Instrument><Microscopes><Microscope Id="Microscope:1" Name="Axioscan 7"/></Microscopes>
<Objectives><Objective Id="Objective:1" Name="Plan-Apochromat 20x/0.8"><NominalMagnification>20</NominalMagnification></Objective></Objectives></Instrument>
<Document><Name>Z-1</Name><CreationDate>2024-03-29T18:11:10</CreationDate></Document>
<Application><Name>ZEN (blue edition)</Name><Version>3.5</Version></Application></Information>
<Scaling><Items><Distance Id="X"><Value>{mpp * 1e-6}</Value></Distance><Distance Id="Y"><Value>{mpp * 1e-6}</Value></Distance></Items></Scaling>
</Metadata></ImageDocument>"""
    attachments = []
    if label is not None:
        attachments.append(("Label", "JPG", jpeg(label)))
    if macro is not None:
        embedded_xml = f"<ImageDocument><Metadata><Information><Image><SizeX>{macro.shape[1]}</SizeX><SizeY>{macro.shape[0]}</SizeY></Image></Information></Metadata></ImageDocument>"
        attachments.append(("SlidePreview", "CZI", czi([(macro, 0, 0, 1, 0, 0)], "raw", embedded_xml, [])))
    path.write_bytes(czi(tiles, compression, xml, attachments))


def write_vsi(folder: Path, name: str, image: UInt8[np.ndarray, "H W 3"], levels: int, tile: int = 256, compression: str = "jpeg",
              origin: tuple[int, int] = (0, 0), mpp: float = 0.5, objective: float = 20.0, overview: np.ndarray | None = None,
              thumbnail: np.ndarray | None = None, missing: set[tuple[int, int]] = frozenset()) -> list[np.ndarray]:
    """Olympus VSI: name.vsi, a TIFF whose tag tree (from byte 8) describes each pyramid, and _name_/stackN/frame_t.ets with the tiles.
    The slide's tiles start at the tile origin (negative: the stored grid has that many white px before the slide) and level n is 2^n
    times smaller; `compression` is "jpeg", "j2k" (lossless) or "raw" (BGR). Level 0 tiles (column, row) in `missing` are left out,
    to show the background. The overview, if given, is a one-level pyramid before the slide's. Returns the slide's levels as stored."""
    import imagecodecs

    def field(tag: int, kind: int, data: bytes = b"", inline: int | None = None) -> bytes:
        if inline is not None:
            return struct.pack("<iiIi", kind | 0x40000000, tag, 0, inline)
        return struct.pack("<iiIi", kind, tag, 0, len(data)) + data

    def container(fields: list[bytes]) -> bytes:
        """fields linked by offsets from the container's start, the last with none"""
        out, at = bytearray(struct.pack("<hhiqii", 24, 21321, 0, 24, len(fields), 0)), 24
        for i, item in enumerate(fields):
            at += len(item)
            out += item[:8] + struct.pack("<I", at if i < len(fields) - 1 else 0) + item[12:]
        return bytes(out)

    def ets(grid: list[np.ndarray], how: str, skip: set[tuple[int, int]]) -> bytes:
        """grid: the stored levels, each a whole number of tiles"""
        codec = {"raw": 0, "jpeg": 2, "j2k": 3}[how]
        extra = (b"ETS\0" + struct.pack("<9i", 0x30003, 2, 3, 4, codec, 90, tile, tile, 1) + bytes(68)
                 + bytes([255, 255, 255]).ljust(40, b"\0") + struct.pack("<ii", 1 if how == "raw" else 0, 1)).ljust(228, b"\0")
        body, chunks = bytearray(), []
        for level, pixels in enumerate(grid):
            for row in range(pixels.shape[0] // tile):
                for column in range(pixels.shape[1] // tile):
                    if level == 0 and (column, row) in skip:
                        continue
                    piece = np.ascontiguousarray(pixels[row * tile:(row + 1) * tile, column * tile:(column + 1) * tile])
                    data = (piece[..., ::-1].tobytes() if how == "raw" else jpeg(piece) if how == "jpeg"
                            else imagecodecs.jpeg2k_encode(piece, level=0, codecformat="J2K", reversible=True))
                    chunks.append(struct.pack("<i4iqii", 0, column, row, 0, level, 64 + 228 + len(body), len(data), 0))
                    body += data
        chunks_at = 64 + 228 + len(body)
        head = b"SIS\0" + struct.pack("<iiiqiiqii", 64, 2, 4, 64, 228, 0, chunks_at, len(chunks), 0)
        return head.ljust(64, b"\0") + extra + bytes(body) + b"".join(chunks)

    def stored(pixels: np.ndarray, count: int, left: int, top: int) -> list[np.ndarray]:
        """the levels of `pixels` placed `left`, `top` px into a white grid of whole tiles (at level 0; halved with each level)"""
        grid = np.full((top + pixels.shape[0], left + pixels.shape[1], 3), 255, np.uint8)
        grid[top:, left:] = pixels
        out = []
        for _ in range(count):
            out.append(np.pad(grid, ((0, -grid.shape[0] % tile), (0, -grid.shape[1] % tile), (0, 0)), constant_values=255))
            grid = halve(grid)
        return out

    pixels_folder = folder / f"_{name}_"
    pyramids = []
    if overview is not None:
        (pixels_folder / "stack1").mkdir(parents=True, exist_ok=True)
        (pixels_folder / "stack1" / "frame_t.ets").write_bytes(ets(stored(overview, 1, 0, 0), "jpeg", set()))
        pyramids.append(("Overview", overview.shape, (0, 0), 10.0, 2.0))
    (pixels_folder / "stack10001").mkdir(parents=True, exist_ok=True)
    (pixels_folder / "stack10001" / "frame_t.ets").write_bytes(ets(stored(image, levels, -origin[0], -origin[1]), compression, missing))
    pyramids.append((f"{objective:g}x", image.shape, origin, mpp, objective))
    fields = [field(2109, 1, inline=0)]  # document properties: no pyramid yet
    for stack_name, shape, (x, y), scale, magnification in pyramids:
        fields += [field(2002, 1, inline=0), field(2018, 1, inline=0), field(2030, 8192, (stack_name + "\0").encode("utf-16le")),
                   field(2053, 259, struct.pack("<4i", 0, 0, shape[1], shape[0])), field(2410, 256, struct.pack("<2i", x, y)),
                   field(2019, 260, struct.pack("<2d", scale, scale)), field(120060, 10, struct.pack("<d", magnification))]
    tags = container(fields)
    # after the tag tree, the photo as a one-strip uncompressed RGB TIFF directory
    photo = thumbnail if thumbnail is not None else np.full((8, 8, 3), 255, np.uint8)
    strip_at = 8 + len(tags)
    ifd_at = strip_at + photo.nbytes + photo.nbytes % 2
    bits_at = ifd_at + 2 + 12 * 9 + 4
    entries = [(256, 4, 1, photo.shape[1]), (257, 4, 1, photo.shape[0]), (258, 3, 3, bits_at), (259, 3, 1, 1), (262, 3, 1, 2),
               (273, 4, 1, strip_at), (277, 3, 1, 3), (278, 4, 1, photo.shape[0]), (279, 4, 1, photo.nbytes)]
    out = bytearray(b"II*\0" + struct.pack("<I", ifd_at)) + tags + photo.tobytes() + bytes(photo.nbytes % 2)
    out += struct.pack("<H", len(entries)) + b"".join(struct.pack("<HHII", *entry) for entry in entries) + struct.pack("<I", 0)
    out += struct.pack("<3H", 8, 8, 8)
    (folder / f"{name}.vsi").write_bytes(bytes(out))
    grids = stored(image, levels, -origin[0], -origin[1])
    for column, row in missing:
        grids[0][row * tile:(row + 1) * tile, column * tile:(column + 1) * tile] = 255
    return [grid[-origin[1] // 2 ** i:, -origin[0] // 2 ** i:][:image.shape[0] // 2 ** i, :image.shape[1] // 2 ** i] for i, grid in enumerate(grids)]
