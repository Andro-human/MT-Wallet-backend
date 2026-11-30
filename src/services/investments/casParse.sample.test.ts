import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseCasPdf, BadPasswordError } from "./casParse.js";
import { normalizeCas } from "./casNormalize.js";
import { buildImportPlan } from "./importPlan.js";

// Runs only on a machine that has the owner's real statement and its password
// (CAS_SAMPLE_PASSWORD). Private statements never enter the repository.
const dir = resolve(process.cwd(), "../investment-samples");
const file = existsSync(dir) ? readdirSync(dir).find((name) => /^CAS_.*\.pdf$/.test(name)) : undefined;
const password = process.env.CAS_SAMPLE_PASSWORD;
const skip = !file || !password ? "real CAS sample or CAS_SAMPLE_PASSWORD not present" : false;

test("the real detailed CAS parses, normalizes and reconciles", { skip }, async () => {
  const parsed = await parseCasPdf(new Uint8Array(readFileSync(join(dir, file!))), password!);
  const { import: imp, schemes, refusals } = normalizeCas(parsed);
  assert.deepEqual(refusals, []);
  assert.ok(imp);
  const plan = buildImportPlan(imp, schemes, []);
  assert.deepEqual(plan.refusals, []);
  assert.ok(plan.funds.length > 0);
  assert.ok(plan.funds.every((fund) => fund.reconciled));
  assert.equal(new Set(imp.transactions.map((t) => t.source_key)).size, imp.transactions.length);
});

test("the real CAS rejects a wrong password with the fixed error", { skip }, async () => {
  await assert.rejects(
    parseCasPdf(new Uint8Array(readFileSync(join(dir, file!))), "definitely-wrong"),
    BadPasswordError,
  );
});
