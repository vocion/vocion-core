const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * "25 Sep 13:01 UTC" — a date a pause carries.
 * @param iso - The moment.
 */
export function pausedSince(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) {
    return iso;
  }
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.toISOString().slice(11, 16)} UTC`;
}
