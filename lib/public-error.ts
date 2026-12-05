/**
 * An error whose message is written for readers and may be returned by an API.
 * Anything else is logged on the server and answered with a fixed message, so
 * internal details (SQL, file paths, upstream responses) never reach the page.
 */
export class PublicError extends Error {}

export const GENERIC_ERROR_MESSAGE = "資料暫時無法取得，請稍後再試。";

export function publicMessage(error: unknown, context: string) {
  if (error instanceof PublicError) return error.message;
  console.error(`[${context}]`, error);
  return GENERIC_ERROR_MESSAGE;
}
