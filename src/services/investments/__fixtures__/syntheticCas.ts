import type { ParsedCas, ParsedCasTransaction } from "../casNormalize.js";

const txn = (
  date: string,
  type: string,
  amount: string | null,
  units: string | null,
  nav: string | null,
  balance: string | null,
  description = type,
): ParsedCasTransaction => ({ date, type, amount, units, nav, balance, description });

/**
 * Invented funds and amounts. Covers: SIP buys with stamp duty, two identical
 * same-day purchases, a cancelled-SIP notice, a partial redemption with STT,
 * a reversed purchase, and a fund redeemed in full.
 */
export function syntheticCas(): ParsedCas {
  return {
    file_type: "CAMS",
    cas_type: "DETAILED",
    statement_period: { from: "01-Jan-2020", to: "30-Jun-2026" },
    parse_warnings: [],
    folios: [
      {
        folio: "1111111 / 0",
        schemes: [
          {
            scheme: "Example Flexi Cap Fund - Direct Growth",
            rta_code: "EXFC",
            isin: "INF000A01011",
            open: "0.000",
            close: "250.000",
            valuation: { value: "30000.00" },
            transactions: [
              txn("2026-01-05", "PURCHASE_SIP", "9999.50", "100.000", "99.995", "100.000"),
              txn("2026-01-05", "STAMP_DUTY_TAX", "0.50", null, null, null),
              txn("2026-02-05", "PURCHASE", "4999.75", "50.000", "99.995", "150.000"),
              txn("2026-02-05", "STAMP_DUTY_TAX", "0.25", null, null, null),
              txn("2026-02-05", "PURCHASE", "4999.75", "50.000", "99.995", "200.000"),
              txn("2026-02-05", "STAMP_DUTY_TAX", "0.25", null, null, null),
              txn("2026-03-05", "MISC", null, null, null, null, "***SIP Cancelled***"),
              txn("2026-04-05", "PURCHASE", "9999.50", "90.000", "111.1056", "290.000"),
              txn("2026-04-05", "STAMP_DUTY_TAX", "0.50", null, null, null),
              txn("2026-04-07", "REVERSAL", "-9999.50", "-90.000", "111.1056", "200.000"),
              txn("2026-05-05", "PURCHASE_SIP", "9999.50", "80.000", "124.9938", "280.000"),
              txn("2026-05-05", "STAMP_DUTY_TAX", "0.50", null, null, null),
              txn("2026-06-10", "REDEMPTION", "-3899.80", "-30.000", "130.00", "250.000"),
              txn("2026-06-10", "STT_TAX", "0.20", null, null, null),
            ],
          },
        ],
      },
      {
        folio: "2222222",
        schemes: [
          {
            scheme: "Example Mid Cap Fund - Direct Growth",
            rta_code: "EXMC",
            isin: "INF000B01012",
            open: "0.000",
            close: "0.000",
            valuation: { value: "0.00" },
            transactions: [
              txn("2026-01-10", "PURCHASE", "19999.00", "200.000", "99.995", "200.000"),
              txn("2026-01-10", "STAMP_DUTY_TAX", "1.00", null, null, null),
              txn("2026-06-20", "REDEMPTION", "-21999.78", "-200.000", "110.00", "0.000"),
              txn("2026-06-20", "STT_TAX", "0.22", null, null, null),
            ],
          },
        ],
      },
    ],
  };
}
