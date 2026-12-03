import { test } from "node:test";
import assert from "node:assert/strict";
import { excelDateTime, readFirstSheet, readWorkbook, UnreadableWorkbookError } from "./xlsx.js";
import { storedZip, testWorkbook } from "./__fixtures__/zipBuilder.js";

const cover = { name: "Cover", rows: ['<c r="A1" t="s"><v>0</v></c>'] };
const trades = {
  name: "Spot Orders",
  rows: ['<c r="A1" t="s"><v>1</v></c><c r="B1"><v>45818.427083333336</v></c><c r="C1"><v>0.00123456</v></c>'],
};

test("every sheet is read by name, in workbook order, and the first sheet stays what readFirstSheet returns", () => {
  const bytes = testWorkbook([cover, trades], { shared: ["Report", "BTCINR"] });
  const wb = readWorkbook(bytes);
  assert.deepEqual(wb.sheets.map((s) => s.name), ["Cover", "Spot Orders"]);
  assert.deepEqual(wb.sheets[1].rows[0], ["BTCINR", "45818.427083333336", "0.00123456"]);
  assert.deepEqual(readFirstSheet(bytes), [["Report"]]);
  assert.equal(wb.date1904, false);
  assert.equal(readWorkbook(testWorkbook([cover], { shared: ["x"], date1904: true })).date1904, true);
});

test("an Excel date-time serial reads as its wall-clock date and time, to the second", () => {
  assert.deepEqual(excelDateTime("45818.427083333336", false), { date: "2025-06-10", time: "10:15:00" });
  assert.deepEqual(excelDateTime("45901.99998842593", false), { date: "2025-09-01", time: "23:59:59" });
  assert.deepEqual(excelDateTime("44356.427083333336", true), { date: "2025-06-10", time: "10:15:00" });
  assert.deepEqual(excelDateTime("2025-06-10T10:15:00", false), { date: "2025-06-10", time: "10:15:00" });
  assert.equal(excelDateTime(null, false), null);
  assert.equal(excelDateTime("not a date", false), null);
});

const sheetFiles = (sheetXml: string, extraSheets = "", extraRels = "") => ({
  "xl/workbook.xml": `<workbook><sheets><sheet name="A" sheetId="1" r:id="rId1"/>${extraSheets}</sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/>${extraRels}</Relationships>`,
  "xl/worksheets/sheet1.xml": sheetXml,
});

test("a zip whose entries inflate past the total budget is refused, however small each entry is", () => {
  const zeros = "0".repeat(7 * 1024 * 1024);
  const files: Record<string, string> = sheetFiles("<worksheet><sheetData/></worksheet>");
  for (let i = 0; i < 6; i++) files[`pad${i}.bin`] = zeros;
  assert.throws(() => readWorkbook(storedZip(files, { deflate: true })), UnreadableWorkbookError);
  assert.doesNotThrow(() => readWorkbook(storedZip(sheetFiles("<worksheet><sheetData/></worksheet>"), { deflate: true })));
});

test("a row number or column past Excel's limits is refused before any padding is built", () => {
  const bigRow = sheetFiles('<worksheet><sheetData><row r="300000000"><c r="A300000000"><v>1</v></c></row></sheetData></worksheet>');
  assert.throws(() => readWorkbook(storedZip(bigRow)), UnreadableWorkbookError);
  const farCell = sheetFiles('<worksheet><sheetData><row r="1"><c r="ZZZZZZ1"><v>1</v></c></row></sheetData></worksheet>');
  assert.throws(() => readWorkbook(storedZip(farCell)), UnreadableWorkbookError);
});

test("rows of far-right cells within Excel's limits still stop at the workbook's cell budget", () => {
  const rows = Array.from({ length: 200 }, (_, i) => `<row r="${i + 1}"><c r="XFD${i + 1}"><v>1</v></c></row>`).join("");
  assert.throws(() => readWorkbook(storedZip(sheetFiles(`<worksheet><sheetData>${rows}</sheetData></worksheet>`))), UnreadableWorkbookError);
});

test("two sheets pointing at the same part are refused", () => {
  const files = sheetFiles(
    '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>',
    '<sheet name="B" sheetId="2" r:id="rId2"/>',
    '<Relationship Id="rId2" Target="worksheets/sheet1.xml"/>',
  );
  assert.throws(() => readWorkbook(storedZip(files)), UnreadableWorkbookError);
});

const MB = 1024 * 1024;
const fast = (files: Record<string, string>) => {
  const started = performance.now();
  try {
    readWorkbook(storedZip(files));
  } catch (err) {
    assert.ok(err instanceof UnreadableWorkbookError, String(err));
  }
  return performance.now() - started;
};
const repeat = (piece: string) => piece.repeat(Math.ceil(MB / piece.length));

test("a megabyte of unclosed elements in any part is handled in well under a second", () => {
  const sheet = (body: string) => `<worksheet><sheetData>${body}</sheetData></worksheet>`;
  const cases: Record<string, Record<string, string>> = {
    row: sheetFiles(sheet(repeat('<row r="1">'))),
    cell: sheetFiles(sheet(`<row r="1">${repeat('<c r="A1">')}</row>`)),
    value: sheetFiles(sheet(`<row r="1"><c r="A1">${repeat("<v>")}</c></row>`)),
    inlineText: sheetFiles(sheet(`<row r="1"><c r="A1" t="inlineStr"><is>${repeat("<t>")}</is></c></row>`)),
    sharedString: { ...sheetFiles(sheet("")), "xl/sharedStrings.xml": `<sst>${repeat("<si>")}</sst>` },
    sharedText: { ...sheetFiles(sheet("")), "xl/sharedStrings.xml": `<sst><si>${repeat("<t>")}</si></sst>` },
    sheet: { ...sheetFiles(sheet("")), "xl/workbook.xml": `<workbook><sheets>${repeat("<sheet ")}</sheets></workbook>` },
    relationship: { ...sheetFiles(sheet("")), "xl/_rels/workbook.xml.rels": `<Relationships>${repeat("<Relationship ")}` },
    workbookPr: {
      ...sheetFiles(sheet("")),
      "xl/workbook.xml": `<workbook>${repeat("<workbookPr ")}<sheets><sheet name="A" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
  };
  for (const [name, files] of Object.entries(cases)) assert.ok(fast(files) < 500, `${name} took too long`);
});

test("tags split by line breaks are read, and tags that only share a prefix are not mistaken for them", () => {
  const files = sheetFiles(
    '<worksheet><cols><col min="1"/></cols><sheetData><row\n r="1"><c\tr="B1"><v>7</v></c></row></sheetData><rowBreaks/><tableParts/></worksheet>',
  );
  assert.deepEqual(readWorkbook(storedZip(files)).sheets[0].rows, [[null, "7"]]);
});
