// Cuts long text to a limit and says so, so nobody mistakes a shortened reply for the whole thing.
export function truncateMarked(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return { text, truncated: false };
  const note = (shown) => `\n\n[Cut short by Agent Hub: ${shown} of ${text.length} characters kept]`;
  const keep = Math.max(0, max - note(max).length);
  return { text: text.slice(0, keep) + note(keep), truncated: true };
}
