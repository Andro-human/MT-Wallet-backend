import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  classify,
  parseIndmoneyDividend,
  parseIndmoneyOrder,
  verifySender,
  type MailHeader,
} from "./brokerMail.js";
import { expected, sampleFile } from "./__fixtures__/privateSamples.js";

// Runs only on the owner's machine against real emails beside expected.json.
// Private files never enter the repository, and nothing here prints their contents.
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
  const raw = readFileSync(file, "utf-8");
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
for (const [i, want] of ((expected?.indmoneyOrders ?? []) as any[]).entries()) {
  const file = sampleFile(want.file);
  test(`private INDmoney order email ${i + 1} verifies and parses`, { skip: !file && "no sample" }, () => {
    const mail = readEml(file!);
    assert.deepEqual(verifySender(mail.headers, owner(mail.headers)), { ok: true, sender: "indmoney", from: "transactions@transactions.indmoney.com" });
    assert.equal(classify("indmoney", subject(mail.headers)), "indmoney_order");
    assert.deepEqual(parseIndmoneyOrder(subject(mail.headers), mail.html), want.order);
    assert.deepEqual(verifySender(mail.headers, ["someone.else@gmail.com"]), { ok: false, code: "not_to_owner" });
  });
}

const dividend = sampleFile(expected?.indmoneyDividend?.file);
test("the private dividend email verifies through the organisational domain and parses", { skip: !dividend && "no sample" }, () => {
  const mail = readEml(dividend!);
  assert.equal(verifySender(mail.headers, owner(mail.headers)).ok, true);
  assert.equal(classify("indmoney", subject(mail.headers)), "indmoney_dividend");
  assert.deepEqual(parseIndmoneyDividend(subject(mail.headers), mail.html), expected.indmoneyDividend.dividend);
});

const contractNote = sampleFile(expected?.growwContractNoteEmail?.file);
test("the private Groww contract-note email verifies and carries its PDF", { skip: !contractNote && "no sample" }, () => {
  const mail = readEml(contractNote!);
  assert.deepEqual(verifySender(mail.headers, owner(mail.headers)), { ok: true, sender: "groww", from: "noreply@groww.in" });
  assert.equal(classify("groww", subject(mail.headers)), "groww_contract_note");
  assert.equal(mail.pdfs, expected.growwContractNoteEmail.pdfs);
});
