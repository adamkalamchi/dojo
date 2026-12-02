// Code shape (SPEC.md, Size): the counts that make code hard to read, kept in caps.json and only ratcheting down.
// deep: a block nested more than 3 deep in a function; params: a function taking more than 4; silent: a catch that
// drops the error (or a promise's .catch that drops it) with no comment saying why. Built on the TypeScript compiler, like ci/caps.ts.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { files } from '../src/sources/walk.ts';

export type Shape = { deep: number; params: number; silent: number };
const MAX_DEPTH = 3;
const MAX_PARAMS = 4;
const BLOCKS = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.SwitchStatement,
  ts.SyntaxKind.TryStatement,
]);

/** promise.catch(() => {}) or catch(() => null): a rejection dropped without a word. */
const droppedRejection = (n: ts.Node) =>
  ts.isCallExpression(n) &&
  ts.isPropertyAccessExpression(n.expression) &&
  n.expression.name.text === 'catch' &&
  n.arguments.length === 1 &&
  ts.isArrowFunction(n.arguments[0]) &&
  !n.arguments[0].parameters.length &&
  (ts.isBlock(n.arguments[0].body)
    ? !n.arguments[0].body.statements.length
    : n.arguments[0].body.kind !== ts.SyntaxKind.CallExpression);

/** Every shape finding in one file, as "path:line rule". */
function findings(path: string, text: string): string[] {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const at = (n: ts.Node, rule: string) =>
    out.push(`${path}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${rule}`);
  const visit = (n: ts.Node, depth: number): void => {
    if (ts.isFunctionLike(n)) {
      if (n.parameters.length > MAX_PARAMS) at(n, 'params');
      depth = 0;
    }
    const nested =
      BLOCKS.has(n.kind) && !(ts.isIfStatement(n) && ts.isIfStatement(n.parent) && n.parent.elseStatement === n);
    if (nested && depth + 1 > MAX_DEPTH) at(n, 'deep');
    if (ts.isCatchClause(n) && !n.block.statements.length && !/\/[/*]/.test(n.block.getText(sf))) at(n, 'silent');
    if (droppedRejection(n) && !/\/[/*]/.test(text.split('\n')[sf.getLineAndCharacterOfPosition(n.getEnd()).line]))
      at(n, 'silent');
    ts.forEachChild(n, (c) => visit(c, nested ? depth + 1 : depth));
  };
  visit(sf, 0);
  return out;
}

/** All findings in src, grouped by rule. */
export function shape(): Record<keyof Shape, string[]> {
  const by: Record<keyof Shape, string[]> = { deep: [], params: [], silent: [] };
  for (const [abs, rel] of files('src', (r) => r.endsWith('.ts')))
    for (const f of findings(`src/${rel}`, readFileSync(abs, 'utf8')))
      by[f.split(' ')[1] as keyof Shape].push(f.split(' ')[0]);
  return by;
}

if (import.meta.main)
  for (const [rule, list] of Object.entries(shape())) console.log(`${rule} ${list.length}\n  ${list.join('\n  ')}`);
