import crypto from 'node:crypto';

/** First 16 hex characters of the SHA-256 of `text`, for logs and telemetry. */
export function shortHash(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}
