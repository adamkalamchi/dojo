/** One raw record as captured from a source. Never edited after capture. */
export type Rec = {
  source: string; // provider/store, e.g. claude-code, codex, cursor
  kind: string; // line | kv | file | row
  key: string; // stable location inside the source
  at?: string | null; // source timestamp when known
  body: unknown; // exact captured content
  meta?: Record<string, unknown>;
};

export type Stored = Rec & { hash: string; captured_at: string };
