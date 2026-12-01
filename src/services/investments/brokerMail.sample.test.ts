import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  classify,
  parseIndmoneyDividend,
  parseIndmoneyOrder,
  verifySender,
  type MailHeader,
} from "./brokerMail.js";

// Runs only on the owner's machine against real emails in ../investment-samples.
// Private files never enter the repository, and nothing here prints their contents.
const dir = resolve(process.cwd(), "../investment-samples");
const find = (re: RegExp) => (existsSync(dir) ? readdirSync(dir).find((f) => re.test(f)) : undefined);
const nvdaOrder = find(/^BUY order of Nvidia .*\.eml$/);
const vwraOrder = find(/^BUY order of Vanguard FTSE All-World .*\.eml$/);
const dividend = find(/Dividend Received.*\.eml$/);
const contractNote = find(/^Report_ Contract Note .*\.eml$/);

/** Decodes RFC 2047 encoded-words, as Gmail's API does before returning a header. */
const decodeWords = (value: string) =>
  value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=\s*/g, (_, _charset, enc, text) =>
    enc.toUpperCase() === "B"
      ? Buffer.from(text, "base64").toString("utf-8")
      : Buffer.from(text.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (_m: string, h: string) => String.fromCharCode(parseInt(h, 16))), "latin1").toString("utf-8"),
  ).trim();

const quotedPrintable = (text: string) =>
  Buffer.from(text.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), "latin1").toString("utf-8");

function readEml(file: string): { headers: MailHeader[]; html: string; pdfs: number } {
  const raw = readFileSync(resolve(dir, file), "utf-8");
  const split = raw.search(/\r?\n\r?\n/);
  const headers = raw
    .slice(0, split)
    .replace(/\r?\n[ \t]+/g, " ")
    .split(/\r?\n/)
    .map((line) => {
      const at = line.indexOf(":");
      return { name: line.slice(0, at), value: decodeWords(line.slice(at + 1)) };
    });
  const body = raw.slice(split);
  const htmlAt = body.search(/Content-Type: text\/html/i);
  const html = htmlAt < 0 ? quotedPrintable(body) : quotedPrintable(body.slice(htmlAt).split(/\r?\n\r?\n/).slice(1).join("\n\n").split(/\r?\n--/)[0]);
  return { headers, html, pdfs: (raw.match(/Content-Type: application\/pdf/gi) ?? []).length };
}

const owner = (headers: MailHeader[]) => [headers.find((h) => h.name.toLowerCase() === "to")!.value.replace(/.*<|>.*/g, "")];
const subject = (headers: MailHeader[]) => headers.find((h) => h.name.toLowerCase() === "subject")!.value;

test("both real INDmoney order emails verify and parse", { skip: !(nvdaOrder && vwraOrder) && "no sample" }, () => {
  for (const [file, expected] of [
    [nvdaOrder!, { name: "Nvidia", amount: "212.2", price: "155.71", shares: "1.358761" }],
    [vwraOrder!, { name: "Vanguard FTSE All-World UCITS ETF (USD) Accumulating", amount: "340", price: "182.38", shares: "1.858647" }],
  ] as const) {
    const mail = readEml(file);
    const v = verifySender(mail.headers, owner(mail.headers));
    assert.deepEqual(v, { ok: true, broker: "indmoney", from: "transactions@transactions.indmoney.com" });
    assert.equal(classify("indmoney", subject(mail.headers)), "indmoney_order");
    const order = parseIndmoneyOrder(subject(mail.headers), mail.html);
    assert.deepEqual(order, { side: "BUY", orderType: "Market", ...expected });
    assert.deepEqual(verifySender(mail.headers, ["someone.else@gmail.com"]), { ok: false, code: "not_to_owner" });
  }
});

test("the real dividend email verifies through the organisational domain and parses", { skip: !dividend && "no sample" }, () => {
  const mail = readEml(dividend!);
  assert.equal(verifySender(mail.headers, owner(mail.headers)).ok, true);
  assert.equal(classify("indmoney", subject(mail.headers)), "indmoney_dividend");
  assert.deepEqual(parseIndmoneyDividend(subject(mail.headers), mail.html), {
    name: "Total International Stock Vanguard Etf", amount: "0.11", payDate: "2026-03-24",
  });
});

test("the real Groww contract-note email verifies and carries one PDF", { skip: !contractNote && "no sample" }, () => {
  const mail = readEml(contractNote!);
  assert.deepEqual(verifySender(mail.headers, owner(mail.headers)), { ok: true, broker: "groww", from: "noreply@groww.in" });
  assert.equal(classify("groww", subject(mail.headers)), "groww_contract_note");
  assert.equal(mail.pdfs, 1);
});
