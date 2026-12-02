// Every table has one declared role in the graph. A capability that needs a table must say what it is:
// a source of nodes, of edges, of the owner's statements, evidence records, documents, or bookkeeping.
// The catalog test fails on any table not listed here, so nothing grows into an island beside the graph.
export type Role = 'nodes' | 'edges' | 'statements' | 'evidence' | 'documents' | 'bookkeeping';

export const CATALOG: Record<string, Role> = {
  // nodes: each feeds the `nodes` view
  people: 'nodes',
  companies: 'nodes',
  places: 'nodes',
  topics: 'nodes',
  node_facts: 'nodes',
  node_types: 'nodes',
  // edges: each feeds the `edges` view (or resolves ids for it)
  person_ids: 'edges',
  session_ids: 'edges',
  filing: 'edges',
  mentions: 'edges',
  co_edges: 'edges',
  edge_facts: 'edges',
  legacy_ids: 'edges',
  person_labels: 'edges',
  person_redirects: 'edges',
  company_domains: 'edges',
  person_names: 'nodes',
  // what the owner said that must hold: each feeds the `statements` view
  statement_facts: 'statements',
  card_lanes: 'statements',
  thread_goals: 'statements',
  prefs: 'statements',
  facts: 'statements',
  // the records edges point at, and their search index
  sessions: 'evidence',
  turns: 'evidence',
  embeddings: 'evidence',
  contact_cards: 'evidence',
  // compiled documents (facets of nodes)
  memories: 'documents',
  memory_versions: 'documents',
  memory_covered: 'documents',
  // derive and model bookkeeping
  derive_state: 'bookkeeping',
  derived_segments: 'bookkeeping',
  source_specs: 'bookkeeping',
  inferred: 'bookkeeping',
  refiled: 'bookkeeping',
  thread_seen: 'bookkeeping',
  session_tags: 'bookkeeping',
  link_checks: 'bookkeeping',
  chat_mode: 'bookkeeping',
  er_review: 'bookkeeping',
  lexicon: 'bookkeeping',
  session_alias: 'bookkeeping',
  app_data: 'evidence',
};
