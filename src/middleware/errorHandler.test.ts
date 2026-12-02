import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { errorHandler } from "./errorHandler.js";

async function post(body: string, contentType = "application/json") {
  const logged: string[] = [];
  const app = express();
  app.use(express.json({ limit: "1kb" }));
  app.post("/x", (_req, res) => res.json({ ok: true }));
  app.use(errorHandler(false, (...args) => logged.push(args.map(String).join(" "))));
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/x`, { method: "POST", headers: { "Content-Type": contentType }, body });
    return { status: res.status, logged };
  } finally {
    server.close();
  }
}

test("a malformed JSON body is logged by type only, never its text, and answers 400", async () => {
  const { status, logged } = await post('{"queue_id":"q","password":"Secret-Pass#1"');
  assert.equal(status, 400);
  assert.deepEqual(logged, ["Request body rejected: entity.parse.failed"]);
  assert.ok(!logged.join("").includes("Secret"));
});

test("an oversized body keeps its own status", async () => {
  const { status, logged } = await post(JSON.stringify({ password: "x".repeat(4000) }));
  assert.equal(status, 413);
  assert.deepEqual(logged, ["Request body rejected: entity.too.large"]);
});

test("any other error is still logged and answers 500", async () => {
  const logged: unknown[][] = [];
  const handler = errorHandler(false, (...args) => logged.push(args));
  let status = 0;
  const res = { status: (s: number) => ((status = s), res), json: () => res } as never;
  handler(new Error("boom"), {} as never, res, () => {});
  assert.equal(status, 500);
  assert.equal(logged[0][0], "Unhandled error:");
});
