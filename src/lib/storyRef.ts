// A story is known by its slug. Since 22 Dec 2026 a story has none until the desk makes one, so Samvadia also sends the
// story's id, and that id stands in for the slug everywhere (links, lists, the trace) until there is one.
const ID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export const REF_MAX = 160; // items.slug

export const hasNoSlug = (ref: string): boolean => ID_RE.test(ref);

/** What to call the story: its slug, else its headline, never the bare id. */
export function storyName(ref: string, headline?: string | null): string {
  if (!hasNoSlug(ref)) return ref;
  const words = headline?.trim() ?? "";
  return words ? (words.length > 80 ? `${words.slice(0, 79)}…` : words) : "Story without a slug";
}

/** The slug, or the id of a story that has none; null when the row has neither. */
export function storyRef(slug: unknown, id: unknown): string | null {
  if (typeof slug === "string" && slug) return slug.slice(0, REF_MAX);
  return typeof id === "string" && ID_RE.test(id) ? id.toLowerCase() : null;
}
