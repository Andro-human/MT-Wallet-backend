import { test } from "node:test";
import assert from "node:assert/strict";
import { retryBrokerMail, runBrokerMailNow, type BrokerMailActionDeps } from "./investments.js";
import type { PickupStart } from "../services/investments/brokerMailRunner.js";

function deps(over: Partial<BrokerMailActionDeps> = {}) {
  const calls = { start: 0, requeue: [] as string[] };
  const d: BrokerMailActionDeps = {
    ownerId: async () => "owner",
    start: async (): Promise<PickupStart> => {
      calls.start += 1;
      return { status: "started", done: Promise.resolve() };
    },
    requeueFailed: async (_userId, queueId) => {
      calls.requeue.push(queueId);
      return true;
    },
    ...over,
  };
  return { d, calls };
}

test("only the Gmail owner can start a check", async () => {
  const { d, calls } = deps();
  assert.equal((await runBrokerMailNow("someone-else", d)).status, 403);
  assert.equal(calls.start, 0);
  assert.equal((await runBrokerMailNow("owner", d)).status, 202);
  assert.equal(calls.start, 1);
});

test("a check already running or Gmail not set up is reported, not queued twice", async () => {
  assert.equal((await runBrokerMailNow("owner", deps({ start: async () => ({ status: "busy" }) }).d)).body.code, "busy");
  assert.equal((await runBrokerMailNow("owner", deps({ start: async () => ({ status: "not_set_up" }) }).d)).status, 503);
  assert.equal((await runBrokerMailNow("owner", deps({ ownerId: async () => null }).d)).status, 403);
});

test("retry requeues one failed email and starts a check", async () => {
  const { d, calls } = deps();
  const r = await retryBrokerMail("owner", "q1", d);
  assert.deepEqual(r, { status: 202, body: { success: true, started: true } });
  assert.deepEqual(calls.requeue, ["q1"]);
  assert.equal(calls.start, 1);
});

test("retry while a check runs still requeues, and the running check or the next one takes it", async () => {
  const { d } = deps({ start: async () => ({ status: "busy" }) });
  assert.deepEqual(await retryBrokerMail("owner", "q1", d), { status: 202, body: { success: true, started: false } });
});

test("retry refuses another account and emails that are not failed, without starting a check", async () => {
  const other = deps();
  assert.equal((await retryBrokerMail("someone-else", "q1", other.d)).status, 403);
  assert.deepEqual(other.calls.requeue, []);
  const notFailed = deps({ requeueFailed: async () => false });
  assert.equal((await retryBrokerMail("owner", "q1", notFailed.d)).status, 404);
  assert.equal(notFailed.calls.start, 0);
});
