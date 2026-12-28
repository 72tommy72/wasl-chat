/** `/a/b?token=x#frag` → `/a/b`. Used wherever a URL ends up in logs or error responses. */
export function stripQueryString(url: string): string {
  const end = url.search(/[?#]/);
  return end === -1 ? url : url.slice(0, end);
}
