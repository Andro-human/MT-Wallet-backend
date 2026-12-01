import { test } from "node:test";
import assert from "node:assert/strict";
import { balanceOf } from "./balance.js";

test("a parsed balance is kept to the paisa, and anything unusable is dropped", () => {
  assert.equal(balanceOf(123456.789), 123456.79);
  assert.equal(balanceOf(-250.5), -250.5);
  assert.equal(balanceOf(0), 0);
  for (const bad of [null, undefined, "1200", Number.NaN, Infinity, 1e12]) assert.equal(balanceOf(bad), null);
});
