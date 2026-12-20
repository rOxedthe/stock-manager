import { HttpError } from './http.js';

// Money is stored as integer minor units (paisa / cents) to avoid floating-point errors.
export const CURRENCIES = ['NPR', 'USD', 'INR'];

export function toMinor(major) {
  const n = Number(major);
  if (!Number.isFinite(n) || n < 0 || n > 100_000_000) throw new HttpError(400, 'Invalid amount');
  return Math.round(n * 100);
}

export const toMajor = (minor) => minor / 100;
export const fixed2 = (minor) => (minor / 100).toFixed(2);

/** Parse a provider amount string like "1,000.50" into minor units. */
export function parseProviderAmount(v) {
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}
