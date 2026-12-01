import { inflateRawSync } from "node:zlib";

export type Cell = string | number | null;

const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 200;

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

    if (method === 0) entries.set(name, data);
    else if (method === 8) entries.set(name, inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES }));
    else throw new UnreadableWorkbookError();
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

const textOf = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unescapeXml(m[1])).join("");

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? "A";
  let index = 0;
  for (const ch of letters) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

/**
 * Rows of the workbook's first sheet, by sheet position. Numeric cells come
 * back as the decimal text written in the file, never as JavaScript numbers,
 * so a quantity like 2.468135791 is not rounded. Empty rows are kept as [] so
 * row positions match the spreadsheet.
 */
export function readFirstSheet(bytes: Uint8Array): Cell[][] {
  const entries = unzip(bytes);
  const workbook = entries.get("xl/workbook.xml")?.toString("utf8");
  const rels = entries.get("xl/_rels/workbook.xml.rels")?.toString("utf8");
  if (!workbook || !rels) throw new UnreadableWorkbookError();

  const firstSheetRel = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(workbook)?.[1];
  const target = [...rels.matchAll(/<Relationship\b([^>]*)\/?>/g)]
    .map((m) => m[1])
    .find((attrs) => attrs.includes(`Id="${firstSheetRel}"`));
  const targetPath = target && /Target="([^"]+)"/.exec(target)?.[1];
  if (!targetPath) throw new UnreadableWorkbookError();
  const sheetPath = targetPath.startsWith("/") ? targetPath.slice(1) : `xl/${targetPath.replace(/^\.\//, "")}`;
  const sheet = entries.get(sheetPath)?.toString("utf8");
  if (!sheet) throw new UnreadableWorkbookError();

  const shared = [...(entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((m) => textOf(m[1]));

  const rows: Cell[][] = [];
  for (const rowMatch of sheet.matchAll(/<row\b([^>]*?)\/>|<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const attrs = rowMatch[1] ?? rowMatch[2] ?? "";
    const rowNumber = Number(/\br="(\d+)"/.exec(attrs)?.[1] ?? rows.length + 1);
    const cells: Cell[] = [];
    for (const cellMatch of (rowMatch[3] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const cellAttrs = cellMatch[1];
      const inner = cellMatch[2] ?? "";
      const ref = /\br="([A-Z]+\d+)"/.exec(cellAttrs)?.[1];
      const type = /\bt="([^"]+)"/.exec(cellAttrs)?.[1];
      const raw = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let value: Cell = null;
      if (type === "s" && raw !== undefined) value = shared[Number(raw)] ?? null;
      else if (type === "inlineStr") value = textOf(inner);
      else if (type === "str" || type === "e") value = raw === undefined ? null : unescapeXml(raw);
      else if (type === "b") value = raw === undefined ? null : Number(raw);
      else if (raw !== undefined && raw !== "") value = Number.isFinite(Number(raw)) ? raw.trim() : unescapeXml(raw);
      cells[ref ? columnIndex(ref) : cells.length] = value;
    }
    while (rows.length < rowNumber - 1) rows.push([]);
    rows.push(Array.from(cells, (c) => (c === undefined ? null : c)));
  }
  return rows;
}
