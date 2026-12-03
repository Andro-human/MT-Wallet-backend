import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalDecimal, fromScaled, roundDecimal, toScaled, withinTolerance } from "./units.js";

test("decimal strings round-trip without float error", () => {
  assert.equal(fromScaled(toScaled("2077.657")), "2077.657");
  assert.equal(fromScaled(toScaled("0.1") + toScaled("0.2")), "0.3");
  assert.equal(fromScaled(toScaled("-152.195")), "-152.195");
});

test("the same value printed differently has one canonical form", () => {
  assert.equal(canonicalDecimal("9999.50"), "9999.5");
  assert.equal(canonicalDecimal("9,999.500"), "9999.5");
  assert.equal(canonicalDecimal("0.000"), "0");
  assert.equal(canonicalDecimal(null), "");
});

test("a database number is read at 8 decimals", () => {
  assert.equal(fromScaled(toScaled(2.468135791)), "2.46813579");
});

test("malformed or over-precise input is rejected, not coerced to zero", () => {
  assert.throws(() => toScaled("12.3.4"));
  assert.throws(() => toScaled("abc"));
  assert.throws(() => toScaled("1.123456789"));
});

test("unit comparison allows 0.001 and no more", () => {
  assert.equal(withinTolerance(toScaled("100.000"), toScaled("100.001")), true);
  assert.equal(withinTolerance(toScaled("100.000"), toScaled("100.002")), false);
});

test("figures in exponent form round exactly, as spreadsheets store them", () => {
  assert.equal(roundDecimal("1.5E-3", 8), "0.0015");
  assert.equal(roundDecimal("2.468135791E+2", 6), "246.813579");
  assert.equal(roundDecimal("-4e1", 2), "-40");
  assert.equal(roundDecimal("1,234.565", 2), "1234.57");
  assert.equal(roundDecimal("9999999999999999.99999999", 8), "9999999999999999.99999999");
});

test("a figure no statement can hold is refused at once instead of building a huge number", () => {
  const started = performance.now();
  for (const raw of ["1e300000000", "1e-300000000", `0.${"0".repeat(8_000_000)}1`, "12345678901234567", "1e17"]) {
    assert.equal(roundDecimal(raw, 8), null, raw.slice(0, 20));
  }
  assert.ok(performance.now() - started < 500);
});

test("every accepted figure is accepted again at any precision", () => {
  const widest = roundDecimal("1234567890123456.1234567890123456789012345678901234", 8)!;
  assert.equal(widest, "1234567890123456.12345679");
  assert.notEqual(roundDecimal(widest, 12), null);
  assert.notEqual(roundDecimal(roundDecimal("9.99999999999999e15", 8)!, 12), null);
  assert.equal(roundDecimal("9999999999999999.999999999", 8), null);
  assert.equal(roundDecimal("9999999999999999.5", 0), null);
  assert.equal(roundDecimal("9999999999999999.4", 0), "9999999999999999");
});
