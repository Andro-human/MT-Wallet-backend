import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalDecimal, fromScaled, toScaled, withinTolerance } from "./units.js";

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
