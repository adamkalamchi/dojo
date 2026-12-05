// Size caps, measured on Prettier-formatted code so layout cannot be bent to fit (SPEC.md, Size):
// core's size in code lines (comments and blank lines are free, so an explanation is never cut to fit),
// physical lines per file and per function, and inline import() calls (a deferred import must earn its place).
// Caps may only go down.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { files } from '../src/sources/walk.ts';
import { shape } from './shape.ts';

type Caps = {
  core_lines: number;
  file_lines: number;
  function_lines: number;
  inline_imports: number;
  deep_blocks: number;
  long_params: number;
  silent_errors: number;
  owner_raise?: string[]; // the rule, then each raise, newest first
};
const KEYS = [
  'core_lines',
  'file_lines',
  'function_lines',
  'inline_imports',
  'deep_blocks',
  'long_params',
  'silent_errors',
] as const;

const caps = JSON.parse(readFileSync('caps.json', 'utf8')) as Caps;
const errors: string[] = [];

function baseCaps(): Caps | null {
  const ref = process.env.CAPS_BASE;
  if (!ref) return null;
  try {
    return JSON.parse(execFileSync('git', ['show', `${ref}:caps.json`], { encoding: 'utf8' }));
  } catch {
    return null;
  }
}

function functionSpans(path: string, text: string): { name: string; lines: number; line: number }[] {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const out: { name: string; lines: number; line: number }[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isFunctionLike(n) && 'body' in n && n.body) {
      const start = sf.getLineAndCharacterOfPosition(n.getStart()).line;
      const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line;
      const name = (n as ts.FunctionDeclaration).name?.getText() ?? '<anonymous>';
      out.push({ name, lines: end - start + 1, line: start + 1 });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Lines that hold code: every line a token spans, so a multi-line SQL template counts and a comment does not. */
function codeLines(path: string, text: string): number {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line;
  const lines = new Set<number>();
  const visit = (n: ts.Node) => {
    if (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode) return; // a doc comment
    const kids = n.getChildren(sf);
    if (kids.length) return kids.forEach(visit);
    if (n.kind === ts.SyntaxKind.EndOfFileToken) return;
    for (let l = lineOf(n.getStart(sf)); l <= lineOf(n.getEnd()); l++) lines.add(l);
  };
  visit(sf);
  return lines.size;
}

/** Calls of import() inside a module: each defers a dependency the reader no longer sees at the top. */
function inlineImports(path: string, text: string): number {
  let n = 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) n++;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  return n;
}

// Apps live in each person's own repo (docs/apps.md); everything here is core.
let core = 0;
let imports = 0;
for (const [abs, rel] of files('src', (r) => r.endsWith('.ts'))) {
  const text = readFileSync(abs, 'utf8');
  const lines = text.split('\n').length;
  core += codeLines(abs, text);
  imports += inlineImports(abs, text);
  if (lines > caps.file_lines) errors.push(`src/${rel}: ${lines} lines > ${caps.file_lines}`);
  for (const f of functionSpans(abs, text)) {
    if (f.lines > caps.function_lines)
      errors.push(`src/${rel}:${f.line} ${f.name}: ${f.lines} lines > ${caps.function_lines}`);
  }
}
if (core > caps.core_lines) errors.push(`core: ${core} code lines > ${caps.core_lines}`);
if (imports > caps.inline_imports) errors.push(`inline import() calls: ${imports} > ${caps.inline_imports}`);
// Shape (ci/shape.ts): blocks nested past 3, functions taking more than 4 parameters, errors dropped without a word.
const found = shape();
for (const [k, list] of [
  ['deep_blocks', found.deep],
  ['long_params', found.params],
  ['silent_errors', found.silent],
] as const)
  if (list.length > caps[k]) errors.push(`${k}: ${list.length} > ${caps[k]} (node ci/shape.ts lists them)`);

const base = baseCaps();
if (base) {
  // A cap goes up only by the owner's decision, added to owner_raise in the same change ("date: what and why").
  const decided = JSON.stringify(caps.owner_raise) !== JSON.stringify(base.owner_raise);
  for (const k of KEYS) {
    if (caps[k] > (base[k] ?? Infinity) && !decided)
      errors.push(
        `caps.json ${k} raised ${base[k]} -> ${caps[k]}; caps only ratchet down unless owner_raise records the owner's decision`,
      );
  }
}

if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(
  `caps ok: core ${core}/${caps.core_lines} code lines, inline imports ${imports}/${caps.inline_imports}, ` +
    `deep ${found.deep.length}, long params ${found.params.length}, silent errors ${found.silent.length}`,
);
