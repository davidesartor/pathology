// what a slide's files say about its scan, as label/value rows for the info box; unknown fields are left out
export const TIFF_COMPRESSIONS = {1: "uncompressed", 5: "LZW", 7: "JPEG", 8: "Deflate", 32946: "Deflate", 33003: "JPEG 2000", 33005: "JPEG 2000", 34712: "JPEG 2000", 50000: "Zstandard", 50001: "WebP", 34934: "JPEG XR", 50002: "JPEG XL", 52546: "JPEG XL"};
export function metadataRows({format, width, height, mpp, objective, levels, scanner, scanned, original, software, bytes}) {
  const fileSize = bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
  return [
    ["Format", format],
    ["Pixels", `${width.toLocaleString()} × ${height.toLocaleString()}`],
    ["Scanned area", mpp && `${(width * mpp / 1000).toFixed(1)} × ${(height * mpp / 1000).toFixed(1)} mm`],
    ["Pixel size", mpp && `${+mpp.toFixed(4)} µm`],
    ["Objective", objective && `${+objective}×`],
    ["Levels", String(levels)],
    ["Scanner", scanner],
    ["Scanned", scanned],
    ["Original name", original],
    ["Software", software],
    ["File size", fileSize],
  ].filter(([, value]) => value);
}
