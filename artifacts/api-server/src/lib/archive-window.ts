// Hourly, half-open windows [start, end), aligned to IST (UTC+05:30).
export const ARCHIVE_WINDOW_MS = 60 * 60 * 1000;
export const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
export function windowStartUtcMs(timestamp: number): number {
  return Math.floor((timestamp + IST_OFFSET_MS) / ARCHIVE_WINDOW_MS) * ARCHIVE_WINDOW_MS - IST_OFFSET_MS;
}
