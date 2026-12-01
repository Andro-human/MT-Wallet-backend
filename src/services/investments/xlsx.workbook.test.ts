import { test } from "node:test";
import assert from "node:assert/strict";
import { excelDateTime, readFirstSheet, readWorkbook } from "./xlsx.js";
import { testWorkbook } from "./__fixtures__/zipBuilder.js";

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
