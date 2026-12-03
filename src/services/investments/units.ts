const SCALE = 8;
const FACTOR = 10n ** BigInt(SCALE);
const DECIMAL_RE = /^(-?)(\d+)(?:\.(\d+))?$/;

export const UNIT_TOLERANCE = FACTOR / 1000n;
/** 0.001 BTC is worth thousands of rupees; 0.000001 absorbs CoinDCX's sub-8-decimal instant quantities rounded per trade. */
export const CRYPTO_UNIT_TOLERANCE = FACTOR / 1_000_000n;

export function toScaled(value: string | number): bigint {
  const text = typeof value === "number" ? value.toFixed(SCALE) : value.trim().replace(/,/g, "");
  const match = DECIMAL_RE.exec(text);
  if (!match) throw new Error("not a decimal number");
  const [, sign, whole, fraction = ""] = match;
  if (fraction.length > SCALE) throw new Error("too many decimal places");
  const scaled = BigInt(whole) * FACTOR + BigInt(fraction.padEnd(SCALE, "0"));
  return sign === "-" ? -scaled : scaled;
}

export function fromScaled(scaled: bigint): string {
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const whole = abs / FACTOR;
  const fraction = (abs % FACTOR).toString().padStart(SCALE, "0").replace(/0+$/, "");
  const text = fraction ? `${whole}.${fraction}` : `${whole}`;
  return negative && abs !== 0n ? `-${text}` : text;
}

export function canonicalDecimal(value: string | null | undefined): string {
  return value === null || value === undefined ? "" : fromScaled(toScaled(value));
}

export function withinTolerance(a: bigint, b: bigint): boolean {
  const diff = a > b ? a - b : b - a;
  return diff <= UNIT_TOLERANCE;
}

const LOOSE_DECIMAL_RE = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
/** `units numeric(24,8)` holds 16 integer digits; amounts hold fewer. */
const MAX_INTEGER_DIGITS = 16;
const MAX_SCALE = 40;

/**
 * Decimal text (plain or exponent form, as spreadsheets store it) rounded
 * half away from zero to `places`, in canonical form. Exact: no float
 * arithmetic. Null when the text is not a number, or not one a statement can
 * hold (more than 16 integer digits or 40 decimals): an exponent like 1e300000000
 * would otherwise build a 300-million-digit number on the event loop.
 */
export function roundDecimal(raw: string | number | null | undefined, places: number): string | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim().replace(/,/g, "");
  const match = LOOSE_DECIMAL_RE.exec(text);
  if (!match || (match[2] === "" && !match[3])) return null;
  const [, sign, whole = "", fraction = "", exponentText] = match;
  let digits = (whole + fraction).replace(/^0+(?=\d)/, "") || "0";
  let scale = fraction.length - Number(exponentText ?? 0);
  if (scale > MAX_SCALE || digits.length - scale > MAX_INTEGER_DIGITS) return null;
  if (scale < 0) {
    digits += "0".repeat(-scale);
    scale = 0;
  }
  let value = BigInt(digits);
  if (scale > places) {
    const divisor = 10n ** BigInt(scale - places);
    value = (value + divisor / 2n) / divisor;
  } else {
    value *= 10n ** BigInt(places - scale);
  }
  const magnitude = value.toString().padStart(places + 1, "0");
  const intPart = places === 0 ? magnitude : magnitude.slice(0, -places);
  if (intPart.length > MAX_INTEGER_DIGITS) return null;
  const fracPart = places === 0 ? "" : magnitude.slice(-places).replace(/0+$/, "");
  const result = fracPart ? `${intPart}.${fracPart}` : intPart;
  return sign === "-" && value !== 0n ? `-${result}` : result;
}

export function scaledAt(text: string, places: number): bigint {
  const rounded = roundDecimal(text, places);
  if (rounded === null) throw new Error("not a decimal number");
  const [whole, fraction = ""] = rounded.replace("-", "").split(".");
  const magnitude = BigInt(whole) * 10n ** BigInt(places) + BigInt(fraction.padEnd(places, "0") || "0");
  return rounded.startsWith("-") ? -magnitude : magnitude;
}

export function formatScaled(value: bigint, places: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(places + 1, "0");
  const whole = places === 0 ? digits : digits.slice(0, -places);
  const fraction = places === 0 ? "" : digits.slice(-places).replace(/0+$/, "");
  const text = fraction ? `${whole}.${fraction}` : whole;
  return negative && value !== 0n ? `-${text}` : text;
}

const roundedDivide = (numerator: bigint, denominator: bigint): bigint => {
  const negative = (numerator < 0n) !== (denominator < 0n);
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = (n * 2n + d) / (2n * d);
  return negative ? -q : q;
};

/** a / b rounded half away from zero to `places`, exactly. */
export function divideDecimal(a: string, b: string, places: number): string {
  const precision = 12;
  const numerator = scaledAt(a, precision) * 10n ** BigInt(places);
  const denominator = scaledAt(b, precision);
  if (denominator === 0n) throw new Error("division by zero");
  return formatScaled(roundedDivide(numerator, denominator), places);
}

/** a x b rounded half away from zero to `places`, exactly, as a scaled integer. */
export function multiplyScaled(a: string, b: string, places: number): bigint {
  const precision = 12;
  const product = scaledAt(a, precision) * scaledAt(b, precision);
  return roundedDivide(product * 10n ** BigInt(places), 10n ** BigInt(2 * precision));
}

/** a x b rounded half away from zero to `places`, exactly. */
export function multiplyDecimal(a: string, b: string, places: number): string {
  return formatScaled(multiplyScaled(a, b, places), places);
}
