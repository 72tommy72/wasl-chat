export const API_ORIGIN = (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000').replace(/\/+$/, '');
export const API_BASE = `${API_ORIGIN}/api/v1`;

/** Attachment and avatar URLs come back relative to the API. */
export function assetUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  return url.startsWith('/') ? `${API_ORIGIN}${url}` : url;
}
