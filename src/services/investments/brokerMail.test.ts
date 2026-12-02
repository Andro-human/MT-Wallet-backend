import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classify,
  dollars,
  exchangeDate,
  hashMessageId,
  normalizeAddress,
  parseIndmoneyDividend,
  parseIndmoneyOrder,
  stripCommentsAndQuotes,
  verifySender,
  type MailHeader,
} from "./brokerMail.js";

const OWNER = ["owner.name@gmail.com"];
const results = (dmarc: string) =>
  `mx.google.com; dkim=pass header.i=@transactions.indmoney.com header.s=s1 header.b=abc; spf=pass (google.com: domain of bounce@mail.transactions.indmoney.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=bounce@mail.transactions.indmoney.com; ${dmarc}`;
const headers = (over: Partial<Record<string, string>> = {}, extra: MailHeader[] = []): MailHeader[] => [
  ...extra,
  { name: "Authentication-Results", value: over.ar ?? results("dmarc=pass (p=QUARANTINE sp=QUARANTINE dis=NONE) header.from=transactions.indmoney.com") },
  { name: "DKIM-Signature", value: over.sig ?? "v=1; d=transactions.indmoney.com; s=s1; h=from:to:subject:date; b=x" },
  { name: "From", value: over.from ?? "'Transactions INDmoney' <transactions@transactions.indmoney.com>" },
  { name: "To", value: over.to ?? "ownername@gmail.com" },
  { name: "Subject", value: over.subject ?? "BUY order of Acme Corp for $244.51 is successful" },
];

test("a genuine INDmoney email addressed to the owner is verified", () => {
  assert.deepEqual(verifySender(headers(), OWNER), { ok: true, sender: "indmoney", from: "transactions@transactions.indmoney.com" });
});

test("Google reporting the organisational domain still aligns with the sender", () => {
  const ar = results("dmarc=pass (p=QUARANTINE) header.from=indmoney.com");
  assert.equal(verifySender(headers({ ar }), OWNER).ok, true);
});

test("a Groww email is verified against groww.in", () => {
  const v = verifySender(
    headers({
      ar: "mx.google.com; dkim=pass header.i=@groww.in header.s=g1; dmarc=pass (p=QUARANTINE) header.from=groww.in",
      sig: "v=1; d=groww.in; s=g1; h=From:To:Subject; b=x",
      from: "Groww <noreply@groww.in>",
    }),
    OWNER,
  );
  assert.deepEqual(v, { ok: true, sender: "groww", from: "noreply@groww.in" });
});

test("a broker email whose DKIM signature does not cover To is refused", () => {
  const v = verifySender(headers({ sig: "v=1; d=transactions.indmoney.com; s=s1; h=from:subject:date; b=x" }), OWNER);
  assert.deepEqual(v, { ok: false, code: "dkim_unaligned" });
});

test("only the topmost Authentication-Results counts, and it must be Google's", () => {
  const forged = { name: "Authentication-Results", value: "evil.example; dmarc=pass header.from=transactions.indmoney.com" };
  assert.deepEqual(verifySender(headers({}, [forged]), OWNER), { ok: false, code: "untrusted_auth_results" });
  const failing = results("dmarc=fail header.from=transactions.indmoney.com");
  const lowerPass = { name: "Authentication-Results", value: results("dmarc=pass header.from=transactions.indmoney.com") };
  const h = headers({ ar: failing });
  h.push(lowerPass);
  assert.deepEqual(verifySender(h, OWNER), { ok: false, code: "dmarc_failed" });
});

test("ARC results are never read in place of Authentication-Results", () => {
  const arc = { name: "ARC-Authentication-Results", value: "i=1; mx.google.com; dmarc=pass header.from=transactions.indmoney.com" };
  const h = headers({}, [arc]).filter((x) => x.name !== "Authentication-Results");
  assert.deepEqual(verifySender(h, OWNER), { ok: false, code: "no_auth_results" });
});

test("a pass smuggled into a comment or quoted sender does not count", () => {
  const ar = `mx.google.com; spf=pass (google.com: domain of "dmarc=pass header.from=transactions.indmoney.com"@evil.com designates 1.2.3.4) smtp.mailfrom=x@evil.com; dmarc=fail (p=NONE (nested dmarc=pass)) header.from=evil.com`;
  assert.deepEqual(verifySender(headers({ ar }), OWNER), { ok: false, code: "dmarc_failed" });
  assert.equal(stripCommentsAndQuotes(`a (b (c) d) "e;f" g`), "a   g");
});

test("two dmarc results are refused", () => {
  const ar = results("dmarc=pass header.from=transactions.indmoney.com; dmarc=pass header.from=transactions.indmoney.com");
  assert.deepEqual(verifySender(headers({ ar }), OWNER), { ok: false, code: "dmarc_missing" });
});

test("lookalike senders and unaligned domains fail", () => {
  assert.equal(verifySender(headers({ from: "<transactions@transactions.indmoney.com.evil.com>" }), OWNER).ok, false);
  assert.deepEqual(verifySender(headers({ from: "<alerts@transactions.indmoney.com>" }), OWNER), { ok: false, code: "unknown_sender" });
  const ar = "mx.google.com; dmarc=pass header.from=groww.in";
  assert.deepEqual(verifySender(headers({ ar }), OWNER), { ok: false, code: "dmarc_unaligned" });
  assert.deepEqual(verifySender(headers({ from: "<a@x.com>, <transactions@transactions.indmoney.com>" }), OWNER), { ok: false, code: "from_unclear" });
});

test("mail addressed to anyone but the owner fails, Gmail dots and tags aside", () => {
  assert.equal(verifySender(headers({ to: "Owner <Owner.Name+broker@googlemail.com>" }), OWNER).ok, true);
  assert.deepEqual(verifySender(headers({ to: "someone.else@gmail.com" }), OWNER), { ok: false, code: "not_to_owner" });
  assert.deepEqual(verifySender(headers({ to: "ownername@gmail.com, other@gmail.com" }), OWNER), { ok: false, code: "not_to_owner" });
  assert.equal(normalizeAddress("A.B+x@GoogleMail.com"), "ab@gmail.com");
  assert.equal(normalizeAddress("a.b+x@example.com"), "a.b+x@example.com");
});

test("subjects decide the kind of broker email", () => {
  assert.equal(classify("groww", "Report: Contract Note | 13-08-2026"), "groww_contract_note");
  assert.equal(classify("groww", "Contract Note for 06-02-2023"), "groww_contract_note");
  assert.equal(classify("groww", "Your monthly statement"), "other");
  assert.equal(classify("indmoney", "BUY order of Acme Corp for $244.51 is successful"), "indmoney_order");
  assert.equal(classify("indmoney", "SELL order of Acme Corp for $244.51 is successful"), "indmoney_order");
  assert.equal(classify("indmoney", "🔔 Someone, Dividend Received: $0.27 from Example World Stock Etf | Check Now"), "indmoney_dividend");
  assert.equal(classify("indmoney", "Weekly market wrap"), "other");
});

const orderHtml = (amount = "$244.51", shares = "2.468136") =>
  `<html><style>td{color:red}</style><table><tr><td>Ticker:</td><td>Acme Corp</td></tr><tr><td>Amount:</td><td>${amount}</td></tr>`
  + `<tr><td>Price:</td><td>$98.77</td></tr><tr><td>Shares:</td><td>${shares}</td></tr><tr><td>Order Type:</td><td>Market</td></tr></table></html>`;

test("an order email gives name, amount, price and shares", () => {
  assert.deepEqual(parseIndmoneyOrder("BUY order of Acme Corp for $244.51 is successful", orderHtml()), {
    side: "BUY", name: "Acme Corp", amount: "244.51", price: "98.77", shares: "2.468136", orderType: "Market",
  });
  assert.equal(parseIndmoneyOrder("BUY order of Acme Corp for $1,234.5 is successful", orderHtml("$1,234.5"))?.amount, "1234.5");
  assert.equal(parseIndmoneyOrder("BUY order of Acme Corp", orderHtml("$12,34.5")), null);
  assert.equal(parseIndmoneyOrder("BUY order of Acme Corp", orderHtml("244.51")), null);
});

test("amounts are read strictly", () => {
  assert.equal(dollars("$0.27"), "0.27");
  assert.equal(dollars("$1,000"), "1000");
  assert.equal(dollars("$1.234"), null);
  assert.equal(dollars("USD 5"), null);
});

const dividendHtml = `<p>Hi Someone,</p><p>You have received a</p><b>dividend of $0.27</b><p>from your US stock holding in</p><b>Example World Stock Etf</b><p>on 19 June 2026.</p>`;
const dividendSubject = "🔔 Someone, Dividend Received: $0.27 from Example World Stock Etf | Check Now";

test("a dividend email gives the net amount, the security and the payout date", () => {
  assert.deepEqual(parseIndmoneyDividend(dividendSubject, dividendHtml), {
    name: "Example World Stock Etf", amount: "0.27", payDate: "2026-06-19",
  });
  assert.equal(parseIndmoneyDividend(dividendSubject.replace("$0.27", "$0.12"), dividendHtml), null);
});

test("trade dates follow the exchange's clock, across midnight", () => {
  const sent = new Date("2026-05-11T19:39:04Z");
  assert.equal(exchangeDate(sent, "US"), "2026-05-11");
  assert.equal(exchangeDate(new Date("2026-05-12T03:30:00Z"), "US"), "2026-05-11");
  assert.equal(exchangeDate(new Date("2026-06-01T13:48:47Z"), "LSE"), "2026-06-01");
  assert.equal(exchangeDate(new Date("2026-07-01T23:30:00Z"), "LSE"), "2026-07-02");
});

test("Message-IDs are stored only as a hash", () => {
  const h = hashMessageId("<abc@ses.example>");
  assert.equal(h.length, 32);
  assert.equal(h, hashMessageId(" <abc@ses.example> "));
});

test("mail fetched by Gmail over POP, or with foreign headers above Google's result, is not trusted", () => {
  assert.deepEqual(verifySender(headers({}, [{ name: "X-Gmail-Fetch-Info", value: "owner@example.com 1 pop.example.com 995" }]), OWNER), {
    ok: false, code: "fetched_mail",
  });
  assert.deepEqual(verifySender(headers({}, [{ name: "X-Mailer", value: "x" }]), OWNER), { ok: false, code: "untrusted_auth_results" });
  const trace = ["Delivered-To", "Received", "X-Google-Smtp-Source", "X-Received", "ARC-Seal", "ARC-Message-Signature", "ARC-Authentication-Results", "Return-Path", "Received", "Received-SPF"]
    .map((name) => ({ name, value: "x" }));
  assert.equal(verifySender(headers({}, trace), OWNER).ok, true);
});

test("a display name that looks like an allowed address does not pass as the sender", () => {
  assert.deepEqual(verifySender(headers({ from: "<transactions@transactions.indmoney.com> <x@transactions.indmoney.com>" }), OWNER), {
    ok: false, code: "from_unclear",
  });
  assert.deepEqual(verifySender(headers({ from: "transactions@transactions.indmoney.com <x@transactions.indmoney.com>" }), OWNER), {
    ok: false, code: "from_unclear",
  });
});

test("an encoded subject is decoded before it is classified", () => {
  const encoded = `=?UTF-8?B?${Buffer.from("🔔 A, Dividend Received: $0.27 from X | Check Now").toString("base64")}?=`;
  assert.equal(classify("indmoney", encoded), "indmoney_dividend");
});

const camsHeaders = (dkim: string, signatures: string[]): MailHeader[] => [
  {
    name: "Authentication-Results",
    value: `mx.google.com; ${dkim} spf=pass smtp.mailfrom=donotreply@camsonline.com; dmarc=pass (p=QUARANTINE) header.from=camsonline.com`,
  },
  ...signatures.map((value) => ({ name: "DKIM-Signature", value })),
  { name: "From", value: "CAMS Mailback Server <donotreply@camsonline.com>" },
  { name: "To", value: "owner.name@gmail.com" },
  { name: "Subject", value: "Consolidated Account Statement - CAMS Mailback Request" },
];
const SIGNED_TO = "v=1; a=rsa-sha256; d=camsonline.com; s=mail1; h=From:To:Date:Subject; bh=x; b=y";

test("a statement sender needs its own passing DKIM signature over To", () => {
  const ok = verifySender(camsHeaders("dkim=pass header.i=@camsonline.com header.s=mail1 header.b=abc;", [SIGNED_TO]), OWNER);
  assert.deepEqual(ok, { ok: true, sender: "cams", from: "donotreply@camsonline.com" });

  const spfOnly = verifySender(camsHeaders("", [SIGNED_TO]), OWNER);
  assert.deepEqual(spfOnly, { ok: false, code: "dkim_unaligned" });

  const relay = verifySender(
    camsHeaders("dkim=pass header.i=@relay.example header.s=r1;", ["v=1; d=relay.example; s=r1; h=from:to:subject"]),
    OWNER,
  );
  assert.deepEqual(relay, { ok: false, code: "dkim_unaligned" });

  const noTo = verifySender(
    camsHeaders("dkim=pass header.i=@camsonline.com header.s=mail1;", ["v=1; d=camsonline.com; s=mail1; h=From:Date:Subject"]),
    OWNER,
  );
  assert.deepEqual(noTo, { ok: false, code: "dkim_unaligned" });

  const forgedExtra = verifySender(
    camsHeaders("dkim=pass header.i=@camsonline.com header.s=mail1; dkim=fail header.i=@camsonline.com header.s=mail1;", [
      "v=1; d=camsonline.com; s=mail1; h=From:Date:Subject",
      SIGNED_TO,
    ]),
    OWNER,
  );
  assert.deepEqual(forgedExtra, { ok: false, code: "dkim_unaligned" });
});

test("statement subjects classify by sender", () => {
  assert.equal(classify("cams", "Consolidated Account Statement - CAMS Mailback Request"), "cams_cas");
  assert.equal(classify("cams", "Change in Base Expense Ratio"), "other");
  assert.equal(
    classify("cdsl", "CDSL Consolidated Account Statement (CAS) across Mutual Funds and Depositories for-OCT2026-1234567890-1-1"),
    "cdsl_cas",
  );
  assert.equal(classify("cdsl", "CDSL newsletter"), "other");
  assert.equal(classify("groww", "Consolidated Account Statement - CAMS Mailback Request"), "other");
});
