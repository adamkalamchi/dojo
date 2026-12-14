// The relations an edge may have. A closed list keeps the graph queryable; anything else is kept as
// `related_to` with the original word in the note, so nothing said is lost.
/** Evidence: a node to the records it appears in. Not links between nodes, so a node's links leave them out. */
export const EVIDENCE = ['in', 'holds', 'mentions', 'wrote', 'corrected_in', 'spoke_in'] as const;
export const RELS = [
  ...EVIDENCE,
  // structure
  'needs',
  'part_of',
  'requested_by',
  'supersedes',
  'contradicts',
  'related_to',
  // identity
  'same_as',
  'not_same_as',
  // people and organizations
  'knows',
  'works_at',
  'founded',
  'invested_in',
  'advises',
  'manages',
  'reports_to',
  'colleague',
  'client_of',
  'partner_of',
  // family
  'spouse',
  'partner',
  'parent',
  'child',
  'sibling',
  'grandparent',
  'grandchild',
  'relative',
  'friend',
] as const;

export type Rel = (typeof RELS)[number];
const SET = new Set<string>(RELS);

/** A relation in the vocabulary, or `related_to` plus the original word to keep in the note. */
export function normalizeRel(rel: string): { rel: Rel; was: string | null } {
  const r = rel
    .toLowerCase()
    .trim()
    .replace(/[^a-z]+/g, '_')
    .replace(/^_|_$/g, '');
  return SET.has(r) ? { rel: r as Rel, was: null } : { rel: 'related_to', was: rel };
}
