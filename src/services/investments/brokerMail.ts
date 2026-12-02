import { createHash } from "node:crypto";

export interface MailHeader {
  name: string;
  value: string;
}

export type Sender = "groww" | "indmoney" | "cams" | "cdsl";
export type MailKind = "groww_contract_note" | "indmoney_order" | "indmoney_dividend" | "cams_cas" | "cdsl_cas" | "other";

/** The only From addresses read. Anything else under the label is skipped unread. */
const SENDERS: Record<string, Sender> = {
  "noreply@groww.in": "groww",
  "transactions@transactions.indmoney.com": "indmoney",
  "donotreply@camsonline.com": "cams",
  "ecas@cdslstatement.com": "cdsl",
};
/** Statement senders must also carry a passing DKIM signature of their own domain that covers To. */
const STATEMENT_SENDERS = new Set<Sender>(["cams", "cdsl"]);
/** DMARC domains Google may report for those senders (it reports the organisational domain for some INDmoney mail). */
const DMARC_DOMAINS = new Set(["groww.in", "indmoney.com", "transactions.indmoney.com", "camsonline.com", "cdslstatement.com"]);

const header = (headers: MailHeader[], name: string) => headers.filter((h) => h.name.toLowerCase() === name);

/** RFC 8601 comments nest; quoted strings may hold anything, including fake results. Both are removed. */
export function stripCommentsAndQuotes(value: string): string {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
      continue;
    }
    if (depth > 0) {
      if (c === "\\") i++;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "(") depth = 1;
    else out += c;
  }
  return out;
}

/** RFC 2047 encoded-words, in case a header reaches us undecoded. */
export function decodeWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=\s*/g, (_, _charset, enc: string, text: string) =>
    enc.toUpperCase() === "B"
      ? Buffer.from(text, "base64").toString("utf-8")
      : Buffer.from(
          text.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (_m: string, h: string) => String.fromCharCode(parseInt(h, 16))),
          "latin1",
        ).toString("utf-8"),
  );
}

/**
 * Each comma-separated part must hold exactly one address: one "@" and at
 * most one "<". A display name that itself looks like an address makes the
 * part unreadable rather than letting the first match win.
 */
function addresses(value: string): string[] {
  const bare = stripCommentsAndQuotes(decodeWords(value));
  return bare
    .split(",")
    .map((part) => {
      if ((part.match(/@/g) ?? []).length !== 1 || (part.match(/</g) ?? []).length > 1) return null;
      const angled = /<([^<>\s]+@[^<>\s]+)>/.exec(part);
      if (angled) return angled[1];
      const plain = /^\s*([^\s<>]+@[^\s<>]+)\s*$/.exec(part);
      return plain ? plain[1] : null;
    })
    .map((a) => (a === null ? "" : a.toLowerCase()));
}

/** Gmail ignores dots and +tags in the local part, and googlemail.com is gmail.com. */
export function normalizeAddress(address: string): string {
  const [local, domain] = address.toLowerCase().split("@");
  const host = domain === "googlemail.com" ? "gmail.com" : domain;
  if (host !== "gmail.com") return `${local}@${host}`;
  return `${local.split("+")[0].replace(/\./g, "")}@${host}`;
}

export type Verified = { ok: true; sender: Sender; from: string } | { ok: false; code: string };

/**
 * A broker email is trusted only when Google's own verdict says so: the
 * topmost Authentication-Results header (Google adds it on receipt, above
 * anything the sender wrote) must be from mx.google.com with exactly one
 * dmarc=pass aligned to an allowed sender, and the mail must be addressed to
 * the owner. Both brokers' DKIM signatures cover To, so a forwarded copy of
 * someone else's genuine email fails the To check.
 */
/**
 * Headers Google adds above its own Authentication-Results on SMTP delivery
 * (checked against real broker mail; Groww mail before 2026 also carries
 * X-Google-Smtp-Source). Anything else above it means the
 * topmost result may have been written by someone other than Google.
 */
const GOOGLE_TRACE_HEADERS = new Set([
  "delivered-to",
  "received",
  "x-google-smtp-source",
  "x-received",
  "arc-seal",
  "arc-message-signature",
  "arc-authentication-results",
  "return-path",
  "received-spf",
]);

export function verifySender(headers: MailHeader[], ownerAddresses: string[]): Verified {
  // Mail pulled in by Gmail's POP fetcher keeps the sender's own headers, so
  // a forged result could sit on top.
  if (header(headers, "x-gmail-fetch-info").length > 0) return { ok: false, code: "fetched_mail" };
  const at = headers.findIndex((h) => h.name.toLowerCase() === "authentication-results");
  if (at < 0) return { ok: false, code: "no_auth_results" };
  if (headers.slice(0, at).some((h) => !GOOGLE_TRACE_HEADERS.has(h.name.toLowerCase()))) {
    return { ok: false, code: "untrusted_auth_results" };
  }
  const results = headers[at];
  const [authserv, ...clauses] = stripCommentsAndQuotes(results.value).split(";").map((s) => s.trim());
  if (authserv.toLowerCase() !== "mx.google.com") return { ok: false, code: "untrusted_auth_results" };
  const dmarc = clauses.filter((c) => /^dmarc\s*=/i.test(c));
  if (dmarc.length !== 1) return { ok: false, code: "dmarc_missing" };
  const verdict = /^dmarc\s*=\s*(\S+)/i.exec(dmarc[0])?.[1]?.toLowerCase();
  const dmarcFrom = /\bheader\.from\s*=\s*(\S+)/i.exec(dmarc[0])?.[1]?.toLowerCase();
  if (verdict !== "pass" || !dmarcFrom || !DMARC_DOMAINS.has(dmarcFrom)) return { ok: false, code: "dmarc_failed" };

  const fromHeaders = header(headers, "from");
  const from = fromHeaders.length === 1 ? addresses(fromHeaders[0].value) : [];
  if (from.length !== 1 || !from[0]) return { ok: false, code: "from_unclear" };
  const sender = SENDERS[from[0]];
  if (!sender) return { ok: false, code: "unknown_sender" };
  const domain = from[0].split("@")[1];
  if (domain !== dmarcFrom && !domain.endsWith(`.${dmarcFrom}`)) return { ok: false, code: "dmarc_unaligned" };
  if (STATEMENT_SENDERS.has(sender) && !signedByDomainOverTo(headers.slice(at + 1), clauses, domain)) {
    return { ok: false, code: "dkim_unaligned" };
  }

  const toHeaders = header(headers, "to");
  const to = toHeaders.length === 1 ? addresses(toHeaders[0].value) : [];
  const owners = new Set(ownerAddresses.map(normalizeAddress));
  if (to.length !== 1 || !to[0] || !owners.has(normalizeAddress(to[0]))) return { ok: false, code: "not_to_owner" };
  return { ok: true, sender, from: from[0] };
}

/**
 * Google's results list each passing signature's domain and selector; the
 * matching DKIM-Signature header must be the sender's own domain and sign To,
 * so a DMARC pass on SPF alone, or a third party's signature, is not enough.
 */
function signedByDomainOverTo(below: MailHeader[], clauses: string[], domain: string): boolean {
  const passes = clauses
    .filter((c) => /^dkim\s*=\s*pass\b/i.test(c))
    .map((c) => ({
      domain: (/\bheader\.d\s*=\s*(\S+)/i.exec(c)?.[1] ?? /\bheader\.i\s*=\s*\S*@(\S+)/i.exec(c)?.[1] ?? "").toLowerCase(),
      selector: (/\bheader\.s\s*=\s*(\S+)/i.exec(c)?.[1] ?? "").toLowerCase(),
    }))
    .filter((p) => p.domain === domain && p.selector);
  const tags = (value: string) =>
    new Map(
      value
        .replace(/\s+/g, "")
        .split(";")
        .map((t) => t.split("="))
        .filter((t) => t.length >= 2)
        .map(([k, ...v]) => [k.toLowerCase(), v.join("=")]),
    );
  const signatures = header(below, "dkim-signature").map((h) => tags(h.value));
  return passes.some((p) => {
    const same = signatures.filter((t) => (t.get("d") ?? "").toLowerCase() === p.domain && (t.get("s") ?? "").toLowerCase() === p.selector);
    return same.length > 0 && same.every((t) => (t.get("h") ?? "").toLowerCase().split(":").includes("to"));
  });
}

export function classify(sender: Sender, subject: string): MailKind {
  const s = decodeWords(subject).trim();
  if (sender === "cams") return s === "Consolidated Account Statement - CAMS Mailback Request" ? "cams_cas" : "other";
  if (sender === "cdsl") {
    return /^CDSL Consolidated Account Statement \(CAS\) across Mutual Funds and Depositories for-[A-Z]{3}\d{4}-/.test(s) ? "cdsl_cas" : "other";
  }
  // "Contract Note for dd-mm-yyyy" until mid-2024, then "Report: Contract Note | dd-mm-yyyy".
  if (sender === "groww") {
    return /^(?:Report: Contract Note \||Contract Note for) \d{2}-\d{2}-\d{4}$/.test(s) ? "groww_contract_note" : "other";
  }
  if (/^(BUY|SELL) order of .+ is successful$/.test(s)) return "indmoney_order";
  if (/Dividend Received: \$[\d,]+(?:\.\d+)? from .+/.test(s)) return "indmoney_dividend";
  return "other";
}

/** Message-IDs can carry recipient tokens, so only a hash is stored. */
export const hashMessageId = (messageId: string) => createHash("sha256").update(messageId.trim()).digest("hex").slice(0, 32);

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/[ ​-‏⁠﻿]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const DOLLARS_RE = /^\$((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)$/;
export const dollars = (text: string) => {
  const m = DOLLARS_RE.exec(text.trim());
  return m ? m[1].replace(/,/g, "") : null;
};

export interface IndmoneyOrder {
  side: "BUY" | "SELL";
  name: string;
  amount: string;
  price: string;
  shares: string;
  orderType: string;
}

export function parseIndmoneyOrder(subject: string, html: string): IndmoneyOrder | null {
  const side = /^(BUY|SELL) order of /.exec(subject.trim())?.[1] as "BUY" | "SELL" | undefined;
  const m = /Ticker:\s*(.+?)\s+Amount:\s*(\S+)\s+Price:\s*(\S+)\s+Shares:\s*(\S+)\s+Order Type:\s*(\S+)/.exec(htmlToText(html));
  if (!side || !m) return null;
  const [, name, amountText, priceText, shares, orderType] = m;
  const amount = dollars(amountText);
  const price = dollars(priceText);
  if (!amount || !price || !/^\d+(?:\.\d{1,9})?$/.test(shares)) return null;
  return { side, name: name.trim(), amount, price, shares, orderType };
}

export interface IndmoneyDividend {
  name: string;
  amount: string;
  payDate: string;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

export function parseIndmoneyDividend(subject: string, html: string): IndmoneyDividend | null {
  const body = /dividend of (\$\S+) from your US stock holding in (.+?) on (\d{1,2}) ([A-Za-z]+) (\d{4})\b/.exec(htmlToText(html));
  const head = /Dividend Received: (\$\S+) from (.+?) \| /.exec(subject);
  if (!body || !head) return null;
  const amount = dollars(body[1]);
  const month = MONTHS.indexOf(body[4].toLowerCase());
  if (!amount || month < 0 || dollars(head[1]) !== amount || head[2].trim() !== body[2].trim()) return null;
  const payDate = `${body[5]}-${String(month + 1).padStart(2, "0")}-${body[3].padStart(2, "0")}`;
  return { name: body[2].trim(), amount, payDate };
}

/** The calendar date at `instant` on the exchange's clock; INDmoney dates trades that way. */
export function exchangeDate(instant: Date, exchange: string): string {
  const timeZone = exchange === "LSE" ? "Europe/London" : "America/New_York";
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
}
