/**
 * An app's downloads, revenue and ratings, in one shape for both stores.
 *
 * Neither store answers these live. Apple writes a sales report per day
 * (gzipped, tab-separated, for the whole account, read by vendor number);
 * Google writes monthly files into the developer account's Cloud Storage
 * bucket (installs and ratings by day, as UTF-16 CSV; earnings once a month
 * closes, zipped). Both map onto `AppSales`, by day where the store gives
 * days. Ratings: Apple's come from its public lookup, per storefront; Google's
 * from the ratings file.
 */

import Papa from 'papaparse';

/** One day's counts. A count the store does not give is null, never 0. */
export type DownloadsDay = {
  date: string;
  /** First-time downloads (Apple) or user installs (Google). */
  downloads: number | null;
  /** Apple: downloads again by someone who had it. Null on Google. */
  redownloads: number | null;
  updates: number | null;
  /** Google: user uninstalls. Null on Apple, which does not say. */
  uninstalls: number | null;
  /** Google: devices with the app installed that day. Null on Apple. */
  activeDevices: number | null;
};

/** Money the developer earns, in the currency the store pays it in. */
export type Proceeds = { currency: string; amount: number; period: string };

export type AppRatings = {
  /** All-time average, 1 to 5. */
  average: number | null;
  /** How many ratings (Apple only; Google's file does not say). */
  count: number | null;
  /** Apple: the current version's average and count. */
  currentVersion: { average: number | null; count: number | null } | null;
  /** Apple: the storefront asked (`us`). Google: null, every country together. */
  storefront: string | null;
  /** Google: the daily average by day, from its ratings file. */
  daily: Array<{ date: string; average: number | null }>;
};

export type AppSales = {
  from: string;
  to: string;
  days: DownloadsDay[];
  proceeds: Proceeds[];
  /** Apple: in-app purchase and subscription units in the period. Null when the store does not say. */
  inAppUnits: number | null;
  ratings: AppRatings | null;
  /** Each part that could not be read, with the reason and what fixes it. */
  unread: Array<{ part: string; error: string }>;
  note: string | null;
};

/**
 * A number out of a report cell, or null.
 * @param cell - The cell, as text.
 */
export function cellNumber(cell: unknown): number | null {
  if (typeof cell !== 'string' || cell.trim() === '') {
    return null;
  }
  const n = Number(cell.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

/**
 * Rows of a delimited report with a header line.
 * @param text - The report.
 * @param delimiter - `\t` for Apple, `,` for Google.
 */
export function reportRows(text: string, delimiter: string): Array<Record<string, string>> {
  const parsed = Papa.parse<Record<string, string>>(text.replace(/^\uFEFF/, ''), { header: true, delimiter, skipEmptyLines: true, dynamicTyping: false });
  return parsed.data;
}

/**
 * Text out of a report file: Google's are UTF-16 with a byte-order mark,
 * Apple's and Google's zipped ones UTF-8.
 * @param bytes - The file.
 */
export function reportText(bytes: Uint8Array): string {
  if (bytes[0] === 0xFF && bytes[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes[0] === 0xFE && bytes[1] === 0xFF) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * Sum amounts by currency, rounded to cents.
 * @param items - Currency and amount pairs.
 * @param period - The period the total covers.
 */
export function proceedsByCurrency(items: Array<{ currency: string; amount: number }>, period: string): Proceeds[] {
  const totals = new Map<string, number>();
  for (const item of items) {
    if (item.currency && Number.isFinite(item.amount)) {
      totals.set(item.currency, (totals.get(item.currency) ?? 0) + item.amount);
    }
  }
  return [...totals].map(([currency, amount]) => ({ currency, amount: Math.round(amount * 100) / 100, period })).sort((a, b) => b.amount - a.amount);
}
