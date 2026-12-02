// Dead code: an export nothing uses (not even its own file), and a source file nothing imports that is not an entry
// point. Run on every push (npm run ci) so a change that replaces something also removes what it replaced. Built on the
// TypeScript compiler the repo already has, the same check knip and ts-prune make.
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

const ENTRIES = /^src\/(cli|serve|collector\/main|hooks\/hook|mcp\/http)\.ts$/; // started by node, launchd or systemd
const cfg = ts.parseJsonConfigFileContent(ts.readConfigFile('tsconfig.json', ts.sys.readFile).config, ts.sys, '.');
const program = ts.createProgram(cfg.fileNames, cfg.options),
  checker = program.getTypeChecker();
const rel = (f: string) => relative('.', f).replaceAll('\\', '/');
const files = program.getSourceFiles().filter((f) => !f.isDeclarationFile && !f.fileName.includes('node_modules'));

const uses = new Map<ts.Symbol, Set<string>>(),
  imported = new Set<string>();
for (const f of files) {
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      const b = n.parent; // const { x } = await import('./m.ts'): the module's x, not the local
      let s =
        ts.isBindingElement(b) && ts.isObjectBindingPattern(b.parent) && (b.propertyName ?? b.name) === n
          ? checker.getTypeAtLocation(b.parent).getProperty(n.text)
          : checker.getSymbolAtLocation(n);
      if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
      const decl = s?.declarations?.[0];
      if (s && decl && !(decl.getSourceFile() === f && (decl as ts.NamedDeclaration).name === n))
        (uses.get(s) ?? uses.set(s, new Set()).get(s)!).add(rel(f.fileName));
    }
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier &&
      ts.isStringLiteral(n.moduleSpecifier)
    )
      imported.add(rel(resolve(dirname(f.fileName), n.moduleSpecifier.text)));
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      ts.isStringLiteral(n.arguments[0])
    )
      imported.add(rel(resolve(dirname(f.fileName), n.arguments[0].text)));
    ts.forEachChild(n, visit);
  };
  visit(f);
}

const found: string[] = [],
  seams: string[] = []; // a seam: an export only tests call (allowed, listed)
for (const f of files.filter((x) => rel(x.fileName).startsWith('src/'))) {
  const name = rel(f.fileName),
    text = readFileSync(f.fileName, 'utf8');
  if (!ENTRIES.test(name) && !imported.has(name) && !text.startsWith('#!') && !text.includes(`node ${name}`))
    found.push(`${name}: nothing imports this file`); // a script says how it is run
  for (const s of checker.getExportsOfModule(checker.getSymbolAtLocation(f) ?? ({} as ts.Symbol))) {
    const where = uses.get(s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s);
    if (!where?.size) found.push(`${name}: ${s.name} is used nowhere`);
    else if (![...where].some((w) => w !== name && !w.startsWith('test/')) && !where.has(name))
      seams.push(`${name}: ${s.name}`);
  }
}
console.log(
  found.length ? found.join('\n') : `unused ok (${seams.length} exports only tests call: ${seams.join(', ')})`,
);
if (found.length && process.argv.includes('--check')) process.exit(1);
