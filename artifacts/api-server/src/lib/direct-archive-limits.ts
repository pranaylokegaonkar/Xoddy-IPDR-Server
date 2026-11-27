// Decimal MB: this is the sum of uncompressed staging-file bytes, not gzip size.
// Keep individual reads and manifest metadata bounded independently of the part.
export const DIRECT_ARCHIVE_LIMITS = Object.freeze({
  inputBytes: 100_000_000,
  sourceBytes: 8 * 1024 * 1024,
  sourceFiles: 16_384,
  timeoutMs: 5 * 60_000,
});
