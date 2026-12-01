import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { requireApiKey } from "./apiKeyAuth.js";

function fakeRes() {
  const out: { status?: number; body?: unknown } = {};
  const res = {
    status(code: number) { out.status = code; return res; },
    json(body: unknown) { out.body = body; return res; },
  } as unknown as Response;
  return { res, out };
}

const req = (headers: Record<string, string>, query: Record<string, string> = {}) =>
  ({ headers, query }) as unknown as Request;

const lookup = async (key: string) => (key === "good" ? { id: "u1" } : null);

test("a valid header key resolves the user", async () => {
  const { res, out } = fakeRes();
  assert.deepEqual(await requireApiKey(req({ "x-api-key": "good" }), res, { lookup }), { id: "u1" });
  assert.equal(out.status, undefined);
});

test("a missing or wrong key is a 401", async () => {
  const missing = fakeRes();
  assert.equal(await requireApiKey(req({}), missing.res, { lookup }), null);
  assert.equal(missing.out.status, 401);

  const wrong = fakeRes();
  assert.equal(await requireApiKey(req({ "x-api-key": "bad" }), wrong.res, { lookup }), null);
  assert.equal(wrong.out.status, 401);
});

test("a key in the query string is not accepted", async () => {
  const { res, out } = fakeRes();
  assert.equal(await requireApiKey(req({}, { api_key: "good" }), res, { lookup }), null);
  assert.equal(out.status, 401);
});

test("routes that opt in also accept a key in the query string, and say so when it is missing", async () => {
  const ok = fakeRes();
  assert.deepEqual(await requireApiKey(req({}, { api_key: "good" }), ok.res, { lookup, allowQueryKey: true }), { id: "u1" });
  const missing = fakeRes();
  assert.equal(await requireApiKey(req({}), missing.res, { lookup, allowQueryKey: true }), null);
  assert.deepEqual(missing.out, { status: 401, body: { success: false, error: "Missing x-api-key header or api_key query param" } });
});

test("the header wins over the query string when both are sent", async () => {
  const { res } = fakeRes();
  assert.deepEqual(await requireApiKey(req({ "x-api-key": "good" }, { api_key: "bad" }), res, { lookup, allowQueryKey: true }), { id: "u1" });
});
