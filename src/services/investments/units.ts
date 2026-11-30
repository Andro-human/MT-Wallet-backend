const SCALE = 8;
const FACTOR = 10n ** BigInt(SCALE);
const DECIMAL_RE = /^(-?)(\d+)(?:\.(\d+))?$/;

export const UNIT_TOLERANCE = FACTOR / 1000n;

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
