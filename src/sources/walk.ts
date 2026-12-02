import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Recursive file list under root, filtered, as [absolute, relative] pairs. Missing root = []. */
export function files(root: string, keep: (rel: string) => boolean): [string, string][] {
  if (!existsSync(root)) return [];
  const out: [string, string][] = [];
  const visit = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) visit(p);
      else if (e.isFile() && keep(relative(root, p))) out.push([p, relative(root, p)]);
    }
  };
  visit(root);
  return out.sort((x, y) => (x[1] < y[1] ? -1 : 1));
}
