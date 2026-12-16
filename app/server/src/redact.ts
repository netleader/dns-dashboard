/** Removes user info (`user:pass@`) from a URL so it can be logged. Anything that is not a URL is returned unchanged. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return url.replace(/\/\/[^/@\s]*@/, '//');
  }
}

/** Removes the values of the OIDC `code` and `state` query parameters from a request URL so it can be logged. */
export function redactQuery(url: string): string {
  return url.replace(/([?&](?:code|state)=)[^&#]*/gi, '$1[redacted]');
}
