/** Upper bound for custom filtering rules per write (lines). */
export const MAX_USER_RULES = 50_000;

/**
 * Validates and normalises a custom rules body: an array of strings with at most `MAX_USER_RULES` lines.
 * Trailing whitespace is trimmed; empty lines and order are kept. Returns an error message when invalid.
 */
export function parseUserRules(body: unknown): { rules: string[] } | { error: string } {
  const rules = body && typeof body === 'object' && !Array.isArray(body) ? (body as { rules?: unknown }).rules : undefined;
  if (!Array.isArray(rules) || !rules.every((r) => typeof r === 'string')) {
    return { error: 'rules must be an array of strings' };
  }
  if (rules.length > MAX_USER_RULES) return { error: `Too many rules (maximum ${MAX_USER_RULES} lines)` };
  return { rules: rules.map((r: string) => r.trimEnd()) };
}
