// Money rules (03 §2/§3): amounts are ALWAYS integer minor units (cents for
// 2-decimal currencies). Float money is forbidden end to end — the DB columns
// are INTEGER, the API speaks *_minor, and the provider's decimal values are
// converted exactly once, at the adapter boundary.
//
// Assumption (documented, unverified against a paid account): HeroSMS quotes
// in 2-decimal currencies (USD/CNY), so minor = round(value * 100).

export const CURRENCY_EXPONENT = 2;

/** Convert a provider decimal amount to integer minor units; null if invalid. */
export function toMinorUnits(amount: unknown): number | null {
  const value = typeof amount === "string" ? Number(amount) : amount;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const minor = Math.round(value * 10 ** CURRENCY_EXPONENT);
  return Number.isSafeInteger(minor) ? minor : null;
}

/** Validate an API-supplied minor amount: a non-negative safe integer. */
export function parseMinor(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}
