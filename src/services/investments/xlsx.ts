import { inflateRawSync } from "node:zlib";

export type Cell = string | number | null;

const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 200;
/** Entries may share one compressed block, so the per-entry cap alone does not bound memory. */
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
/** Excel's own sheet limits. */
const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;
/** Rows and cell slots created across the workbook, padding included. */
const MAX_CELLS = 500_000;
const MAX_SHEETS = 50;

export class UnreadableWorkbookError extends Error {
  constructor() {
    super("unreadable workbook");
  }
}

/**
 * Reads the stored or deflated entries of a zip file from its central
 * directory. Zip64, encryption and other compression methods are refused;
 * the broker exports are small plain workbooks.
 */
export function unzip(bytes: Uint8Array): Map<string, Buffer> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new UnreadableWorkbookError();
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  if (count > MAX_ENTRIES || offset >= buf.length) throw new UnreadableWorkbookError();

  const entries = new Map<string, Buffer>();
  let remaining = MAX_TOTAL_BYTES;
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) throw new UnreadableWorkbookError();
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const size = buf.readUInt32LE(offset + 24);
    const nameLength = buf.readUInt16LE(offset + 28);
    const extraLength = buf.readUInt16LE(offset + 30);
    const commentLength = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString("utf8", offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;

    if (flags & 0x1 || size > MAX_ENTRY_BYTES || compressedSize === 0xffffffff) throw new UnreadableWorkbookError();
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) throw new UnreadableWorkbookError();
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const data = buf.subarray(dataStart, dataStart + compressedSize);
    if (data.length !== compressedSize) throw new UnreadableWorkbookError();

    let content: Buffer;
    if (method === 0) content = data;
    else if (method === 8) {
      if (remaining <= 0) throw new UnreadableWorkbookError();
      try {
        content = inflateRawSync(data, { maxOutputLength: Math.min(MAX_ENTRY_BYTES, remaining) });
      } catch {
        throw new UnreadableWorkbookError();
      }
    } else throw new UnreadableWorkbookError();
    remaining -= content.length;
    if (remaining < 0) throw new UnreadableWorkbookError();
    entries.set(name, content);
  }
  return entries;
}

const unescapeXml = (text: string) =>
  text.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, code: string) => {
    switch (code.toLowerCase()) {
      case "lt": return "<";
      case "gt": return ">";
      case "amp": return "&";
      case "quot": return '"';
      case "apos": return "'";
      default:
        return String.fromCodePoint(
          code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10),
        );
    }
  });

const isTagEnd = (ch: string | undefined) => ch === ">" || ch === "/" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

/**
 * Each `<tag ...>...</tag>` or `<tag .../>` in order. Found with indexOf, so an
 * unclosed element fails at once; lazy regexes rescanned to the end of the
 * part for every unclosed opening, which made a few KB of zip cost minutes.
 * Workbook parts never nest an element inside one of the same name.
 */
function* elements(xml: string, tag: string): Generator<{ attrs: string; inner: string | null }> {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let pos = 0;
  for (;;) {
    const start = xml.indexOf(open, pos);
    if (start < 0) return;
    const after = start + open.length;
    if (!isTagEnd(xml[after])) {
      pos = after;
      continue;
    }
    const gt = xml.indexOf(">", after);
    if (gt < 0) throw new UnreadableWorkbookError();
    if (xml[gt - 1] === "/") {
      yield { attrs: xml.slice(after, gt - 1), inner: null };
      pos = gt + 1;
      continue;
    }
    const end = xml.indexOf(close, gt + 1);
    if (end < 0) throw new UnreadableWorkbookError();
    yield { attrs: xml.slice(after, gt), inner: xml.slice(gt + 1, end) };
    pos = end + close.length;
  }
}

const firstInner = (xml: string, tag: string): string | undefined => {
  for (const el of elements(xml, tag)) return el.inner ?? "";
  return undefined;
};

const textOf = (xml: string) => [...elements(xml, "t")].map((el) => unescapeXml(el.inner ?? "")).join("");

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? "A";
  let index = 0;
  for (const ch of letters) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

function parseSheet(sheet: string, shared: string[], budget: { cells: number }): Cell[][] {
  const spend = (n: number) => {
    budget.cells -= n;
    if (budget.cells < 0) throw new UnreadableWorkbookError();
  };
  const rows: Cell[][] = [];
  for (const row of elements(sheet, "row")) {
    const attrs = row.attrs;
    const rowNumber = Number(/\br="(\d+)"/.exec(attrs)?.[1] ?? rows.length + 1);
    if (rowNumber > MAX_ROW) throw new UnreadableWorkbookError();
    const cells: Cell[] = [];
    for (const cell of elements(row.inner ?? "", "c")) {
      const inner = cell.inner ?? "";
      const ref = /\br="([A-Z]+\d+)"/.exec(cell.attrs)?.[1];
      const type = /\bt="([^"]+)"/.exec(cell.attrs)?.[1];
      const raw = firstInner(inner, "v");
      let value: Cell = null;
      if (type === "s" && raw !== undefined) value = shared[Number(raw)] ?? null;
      else if (type === "inlineStr") value = textOf(inner);
      else if (type === "str" || type === "e" || type === "d") value = raw === undefined ? null : unescapeXml(raw);
      else if (type === "b") value = raw === undefined ? null : Number(raw);
      else if (raw !== undefined && raw !== "") value = Number.isFinite(Number(raw)) ? raw.trim() : unescapeXml(raw);
      const column = ref ? columnIndex(ref) : cells.length;
      if (column >= MAX_COLUMN) throw new UnreadableWorkbookError();
      cells[column] = value;
    }
    spend(Math.max(0, rowNumber - 1 - rows.length) + 1 + cells.length);
    while (rows.length < rowNumber - 1) rows.push([]);
    rows.push(Array.from(cells, (c) => (c === undefined ? null : c)));
  }
  return rows;
}

export interface Workbook {
  sheets: { name: string; rows: Cell[][] }[];
  /** Date serials count from 1904-01-01 instead of 1899-12-30. */
  date1904: boolean;
}

/**
 * Every sheet, in workbook order, by name. Numeric cells come back as the
 * decimal text written in the file, never as JavaScript numbers, so a
 * quantity like 2.468135791 is not rounded. Empty rows are kept as [] so row
 * positions match the spreadsheet. A date cell stays its serial number (or
 * ISO text for t="d"); see `excelDateTime`.
 */
export function readWorkbook(bytes: Uint8Array): Workbook {
  const entries = unzip(bytes);
  const workbook = entries.get("xl/workbook.xml")?.toString("utf8");
  const rels = entries.get("xl/_rels/workbook.xml.rels")?.toString("utf8");
  if (!workbook || !rels) throw new UnreadableWorkbookError();

  const targets = new Map(
    [...elements(rels, "Relationship")].map((el) => [
      /\bId="([^"]+)"/.exec(el.attrs)?.[1] ?? "",
      /\bTarget="([^"]+)"/.exec(el.attrs)?.[1] ?? "",
    ]),
  );
  const shared = [...elements(entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "", "si")].map((el) =>
    textOf(el.inner ?? ""),
  );

  const sheets: Workbook["sheets"] = [];
  const budget = { cells: MAX_CELLS };
  const parts = new Set<string>();
  for (const el of elements(workbook, "sheet")) {
    if (sheets.length >= MAX_SHEETS) throw new UnreadableWorkbookError();
    const name = unescapeXml(/\bname="([^"]*)"/.exec(el.attrs)?.[1] ?? "");
    const target = targets.get(/\br:id="([^"]+)"/.exec(el.attrs)?.[1] ?? "");
    if (!target) throw new UnreadableWorkbookError();
    const path = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
    if (parts.has(path)) throw new UnreadableWorkbookError();
    parts.add(path);
    const sheet = entries.get(path)?.toString("utf8");
    if (!sheet) throw new UnreadableWorkbookError();
    sheets.push({ name, rows: parseSheet(sheet, shared, budget) });
  }
  if (sheets.length === 0) throw new UnreadableWorkbookError();
  const props = elements(workbook, "workbookPr").next();
  return { sheets, date1904: !props.done && /\bdate1904="(1|true)"/.test(props.value.attrs) };
}

/** Rows of the workbook's first sheet. */
export function readFirstSheet(bytes: Uint8Array): Cell[][] {
  return readWorkbook(bytes).sheets[0].rows;
}

/**
 * An Excel date-time cell as written: wall-clock date and time with no zone,
 * to the whole second. Serials are days since the epoch, fraction = time of day.
 */
export function excelDateTime(cell: Cell, date1904: boolean): { date: string; time: string } | null {
  if (cell === null || cell === "") return null;
  const iso = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}:\d{2}))?/.exec(String(cell));
  if (iso) return { date: iso[1], time: iso[2] ?? "00:00:00" };
  const serial = Number(cell);
  if (!Number.isFinite(serial) || serial <= 0) return null;
  const seconds = Math.round(serial * 86_400);
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const at = new Date(epoch + seconds * 1000).toISOString();
  return { date: at.slice(0, 10), time: at.slice(11, 19) };
}
