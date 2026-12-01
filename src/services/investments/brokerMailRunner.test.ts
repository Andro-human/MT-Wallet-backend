import { test } from "node:test";
import assert from "node:assert/strict";
import { passwordDiagnostic, runScheduledBrokerMailPickup } from "./brokerMailRunner.js";

const started = new Date("2026-12-01T10:00:00Z");
const azure = { WEBSITE_SITE_NAME: "mtwallet-backend-uae", WEBSITE_INSTANCE_ID: "abcdef0123456789" };

test("the password diagnostic names the app and process and never the password", () => {
  const line = passwordDiagnostic("ABCDE1234F", azure, started);
  assert.match(line, /^app=mtwallet-backend-uae instance=abcdef01 started=2026-12-01T10:00:00\.000Z password=pan-shaped length=10$/);
  assert.doesNotMatch(line, /ABCDE1234F/);
});

test("the password diagnostic tells an empty or mistyped setting apart", () => {
  assert.match(passwordDiagnostic("", {}, started), /^app=unknown instance=unknown .* password=empty length=0$/);
  assert.match(passwordDiagnostic("ABCDE12340", azure, started), /password=not-pan-shaped length=10/);
});

test("the timer checks broker mail only when the last attempt is over six hours old", async () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const runs: number[] = [];
  const at = (iso: string | null, errIso: string | null = null) => ({
    statuses: async () => [{ source: "gmail-broker", lastSuccess: iso ? new Date(iso) : null, lastError: errIso ? new Date(errIso) : null }],
    run: async () => {
      runs.push(1);
    },
    now: () => now,
  });
  assert.equal(await runScheduledBrokerMailPickup(at("2026-12-01T07:00:00Z")), false);
  assert.equal(await runScheduledBrokerMailPickup(at("2026-12-01T05:00:00Z", "2026-12-01T09:00:00Z")), false);
  assert.equal(await runScheduledBrokerMailPickup(at("2026-12-01T05:59:00Z")), true);
  assert.equal(await runScheduledBrokerMailPickup(at(null)), true);
  assert.equal(runs.length, 2);
});
