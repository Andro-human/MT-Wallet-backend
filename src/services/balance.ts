/** transactions.available_balance is numeric(14,2): paise, and under ₹1e12 either way. */
export function balanceOf(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) >= 1e12) return null;
  return Math.round(value * 100) / 100;
}
