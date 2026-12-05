// a read-only SQLite reader over a file, page by page: tables are walked or searched by rowid, and an index on a text column
// finds a row by its key without reading the table. Enough for Sakura's SVSlide files; WITHOUT ROWID tables are not read
export const SQLITE_PAGE_CACHE = 512;
export async function openSQLite(file) {
  const head = new Uint8Array(await file.slice(0, 100).arrayBuffer());
  if (new TextDecoder().decode(head.subarray(0, 15)) !== "SQLite format 3") return null;
  const pageSize = (head[16] << 8 | head[17]) === 1 ? 65536 : head[16] << 8 | head[17];
  const usable = pageSize - head[20];
  if (head[56] > 1) throw new Error("SQLite files in UTF-16 are not supported");
  const pages = new Map();
  const page = number => {
    let read = pages.get(number);
    pages.delete(number);
    read ??= file.slice((number - 1) * pageSize, number * pageSize).arrayBuffer().then(buffer => new Uint8Array(buffer));
    pages.set(number, read);
    if (pages.size > SQLITE_PAGE_CACHE) pages.delete(pages.keys().next().value);
    return read;
  };
  const varint = (bytes, at) => {
    let value = 0;
    for (let i = 0; i < 8; i++) {
      value = value * 128 + (bytes[at + i] & 127);
      if (!(bytes[at + i] & 128)) return [value, at + i + 1];
    }
    return [value * 256 + bytes[at + 8], at + 9];
  };
  const u32 = (bytes, at) => (bytes[at] << 24 | bytes[at + 1] << 16 | bytes[at + 2] << 8 | bytes[at + 3]) >>> 0;
  // a cell's payload: the part on its page, then its overflow pages unless only the start is wanted
  async function payload(bytes, at, size, index, start = false) {
    const most = index ? Math.floor((usable - 12) * 64 / 255) - 23 : usable - 35;
    if (size <= most) return bytes.subarray(at, at + size);
    const least = Math.floor((usable - 12) * 32 / 255) - 23;
    const local = least + (size - least) % (usable - 4) <= most ? least + (size - least) % (usable - 4) : least;
    if (start) return bytes.subarray(at, at + local);
    const out = new Uint8Array(size);
    out.set(bytes.subarray(at, at + local));
    for (let filled = local, next = u32(bytes, at + local); filled < size && next; ) {
      const overflow = await page(next);
      const part = Math.min(size - filled, usable - 4);
      out.set(overflow.subarray(4, 4 + part), filled);
      filled += part;
      next = u32(overflow, 0);
    }
    return out;
  }
  // a record's values: null, numbers, text or bytes
  const record = bytes => {
    const [headerSize] = varint(bytes, 0), types = [];
    for (let at = varint(bytes, 0)[1]; at < headerSize;) { const [type, next] = varint(bytes, at); types.push(type); at = next; }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), values = [];
    let at = headerSize;
    for (const type of types) {
      if (type === 0) values.push(null);
      else if (type >= 1 && type <= 6) {
        const size = [0, 1, 2, 3, 4, 6, 8][type];
        let value = 0;
        for (let i = 0; i < size; i++) value = value * 256 + bytes[at + i];
        if (bytes[at] & 128) value -= 2 ** (8 * size);
        values.push(value);
        at += size;
      } else if (type === 7) { values.push(view.getFloat64(at)); at += 8; }
      else if (type === 8 || type === 9) values.push(type - 8);
      else if (type >= 12) {
        const size = (type - 12) >> 1;
        values.push(type % 2 ? new TextDecoder().decode(bytes.subarray(at, at + size)) : bytes.subarray(at, at + size));
        at += size;
      }
    }
    return values;
  };
  // every row of a table b-tree, as [rowid, values], in rowid order; with `start`, only the values on the row's page are read
  async function* rows(root, start = false) {
    const bytes = await page(root), base = root === 1 ? 100 : 0, kind = bytes[base];
    const count = bytes[base + 3] << 8 | bytes[base + 4];
    const cells = Array.from({length: count}, (_, i) => bytes[base + (kind === 5 ? 12 : 8) + i * 2] << 8 | bytes[base + (kind === 5 ? 12 : 8) + i * 2 + 1]);
    if (kind === 5) {
      for (const cell of cells) yield* rows(u32(bytes, cell), start);
      yield* rows(u32(bytes, base + 8), start);
    } else if (kind === 13) {
      for (const cell of cells) {
        const [size, afterSize] = varint(bytes, cell), [rowid, at] = varint(bytes, afterSize);
        yield [rowid, record(await payload(bytes, at, size, false, start))];
      }
    } else throw new Error("SQLite table page of an unknown kind");
  }
  // the row with this rowid, or null
  async function row(root, rowid) {
    for (let number = root; ;) {
      const bytes = await page(number), base = number === 1 ? 100 : 0, kind = bytes[base];
      const count = bytes[base + 3] << 8 | bytes[base + 4], cellAt = i => bytes[base + (kind === 5 ? 12 : 8) + i * 2] << 8 | bytes[base + (kind === 5 ? 12 : 8) + i * 2 + 1];
      if (kind === 5) {
        let next = u32(bytes, base + 8);
        for (let i = 0; i < count; i++) if (rowid <= varint(bytes, cellAt(i) + 4)[0]) { next = u32(bytes, cellAt(i)); break; }
        number = next;
      } else if (kind === 13) {
        for (let i = 0; i < count; i++) {
          const [size, afterSize] = varint(bytes, cellAt(i)), [id, start] = varint(bytes, afterSize);
          if (id === rowid) return record(await payload(bytes, start, size, false));
        }
        return null;
      } else throw new Error("SQLite table page of an unknown kind");
    }
  }
  // every key of an index b-tree, as its values (the indexed columns, then the rowid), in key order
  async function* keys(root) {
    const bytes = await page(root), kind = bytes[0];
    const count = bytes[3] << 8 | bytes[4];
    const cells = Array.from({length: count}, (_, i) => bytes[(kind === 2 ? 12 : 8) + i * 2] << 8 | bytes[(kind === 2 ? 12 : 8) + i * 2 + 1]);
    for (const cell of cells) {
      if (kind === 2) yield* keys(u32(bytes, cell));
      const [size, start] = varint(bytes, kind === 2 ? cell + 4 : cell);
      yield record(await payload(bytes, start, size, true));
    }
    if (kind === 2) yield* keys(u32(bytes, 8));
  }
  // the rowid of the first key equal to `key` in its first column (text, compared as bytes), or null
  async function lookup(root, key) {
    for (let number = root; ;) {
      const bytes = await page(number), kind = bytes[0];
      const count = bytes[3] << 8 | bytes[4], cellAt = i => bytes[(kind === 2 ? 12 : 8) + i * 2] << 8 | bytes[(kind === 2 ? 12 : 8) + i * 2 + 1];
      let next = kind === 2 ? u32(bytes, 8) : null;
      for (let i = 0; i < count; i++) {
        const cell = cellAt(i), [size, start] = varint(bytes, kind === 2 ? cell + 4 : cell);
        const values = record(await payload(bytes, start, size, true));
        if (values[0] === key) return values.at(-1);
        if (values[0] > key) { next = kind === 2 ? u32(bytes, cell) : null; break; }
      }
      if (next === null) return null;
      number = next;
    }
  }
  // the schema: each table's root page and column names (from its CREATE TABLE), and each index's root page and table
  const tables = new Map(), indexes = [];
  for await (const [, [type, name, table, root, sql]] of rows(1)) {
    if (type === "table" && sql) tables.set(name.toLowerCase(), {root, columns: sqlColumns(sql)});
    else if (type === "index" && root) indexes.push({table: table.toLowerCase(), root, sql});
  }
  // a table's rows as objects; an INTEGER PRIMARY KEY column holds the rowid
  async function* objects(name) {
    const table = tables.get(name.toLowerCase());
    if (!table) throw new Error(`the file has no ${name} table`);
    for await (const [rowid, values] of rows(table.root))
      yield Object.fromEntries(table.columns.map(({name, rowid: alias}, i) => [name, alias ? rowid : values[i] ?? null]));
  }
  return {tables, indexes, objects, rows, row, lookup, keys};
}
// a CREATE TABLE statement's column names, and which is the rowid's alias
export function sqlColumns(sql) {
  const body = sql.slice(sql.indexOf("(") + 1, sql.lastIndexOf(")"));
  const parts = [];
  let depth = 0, current = "";
  for (const char of body) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && !depth) { parts.push(current); current = ""; } else current += char;
  }
  parts.push(current);
  return parts.map(part => part.trim())
    .filter(part => !/^(constraint|primary|unique|check|foreign)\b/i.test(part))
    .map(part => {
      const name = part.match(/^("(?:[^"]|"")*"|\[[^\]]*\]|`[^`]*`|\S+)/)[1].replace(/^["[`]|["\]`]$/g, "");
      return {name, rowid: /^\S+\s+integer\s+primary\s+key/i.test(part.replace(/^("(?:[^"]|"")*"|\[[^\]]*\]|`[^`]*`)/, "x"))};
    });
}
