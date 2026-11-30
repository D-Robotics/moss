/**
 * Point dynamic imports at the file a name moved to.
 *
 *   node rewrite-dynamic.mjs <repo> <typescript.js> <source.ts> <map.json>
 *
 * Handles `const { a, b } = await import('<source>')` (split per target when
 * needed) and inline `import('<source>').Name` types.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const repo = path.resolve(import.meta.dirname, '../..');
const [sourceRel, mapFile] = process.argv.slice(2);
const where = JSON.parse(fs.readFileSync(mapFile, 'utf8')); // Name -> './target.js' (relative to source dir)
const sourceAbs = path.join(repo, sourceRel);
const sourceDir = path.dirname(sourceAbs);
const sourceStem = sourceAbs.replace(/\.tsx?$/, '');
const roots = [
  'src',
  ...fs.readdirSync(path.join(repo, 'packages')).map((n) => `packages/${n}/src`),
].filter((d) => fs.existsSync(path.join(repo, d)));
const walk = (d, o = []) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) walk(f, o);
    else if (/\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) o.push(f);
  }
  return o;
};
const isSource = (fromFile, spec) =>
  spec.startsWith('.') &&
  path.resolve(path.dirname(fromFile), spec).replace(/\.js$/, '') === sourceStem;
const specFor = (fromFile, target) => {
  let rel = path
    .relative(path.dirname(fromFile), path.join(sourceDir, target))
    .split(path.sep)
    .join('/');
  if (!rel.startsWith('.')) rel = './' + rel;
  return rel;
};
let statements = 0,
  types = 0;
for (const file of roots.flatMap((d) => walk(path.join(repo, d)))) {
  if (file === sourceAbs) continue;
  const text = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const edits = [];
  const visit = (node) => {
    // const { a, b: c } = await import('<source>')
    if (ts.isVariableStatement(node) && node.declarationList.declarations.length === 1) {
      const decl = node.declarationList.declarations[0];
      const init = decl.initializer;
      const call = init && ts.isAwaitExpression(init) ? init.expression : init;
      if (
        decl.name &&
        ts.isObjectBindingPattern(decl.name) &&
        call &&
        ts.isCallExpression(call) &&
        call.expression.kind === ts.SyntaxKind.ImportKeyword &&
        call.arguments.length === 1 &&
        ts.isStringLiteral(call.arguments[0]) &&
        isSource(file, call.arguments[0].text)
      ) {
        const groups = new Map();
        for (const el of decl.name.elements) {
          if (!ts.isIdentifier(el.name) || el.dotDotDotToken || el.initializer) return;
          const imported =
            el.propertyName && ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : el.name.text;
          const target =
            where[imported] ?? `./${path.basename(sourceRel).replace(/\.tsx?$/, '.js')}`;
          if (!groups.has(target)) groups.set(target, []);
          groups
            .get(target)
            .push(imported !== el.name.text ? `${imported}: ${el.name.text}` : el.name.text);
        }
        if (
          groups.size === 1 &&
          [...groups.keys()][0] === `./${path.basename(sourceRel).replace(/\.tsx?$/, '.js')}`
        )
          return;
        const kw = node.declarationList.flags & ts.NodeFlags.Const ? 'const ' : 'let ';
        const out = [...groups]
          .map(
            ([t, names]) => `${kw}{ ${names.join(', ')} } = await import('${specFor(file, t)}');`
          )
          .join(' ');
        edits.push({ start: node.getStart(sf), end: node.getEnd(), text: out });
        statements += 1;
        return;
      }
    }
    // import('<source>').Name
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal) &&
      isSource(file, node.argument.literal.text)
    ) {
      const name =
        node.qualifier && ts.isIdentifier(node.qualifier) ? node.qualifier.text : undefined;
      if (name && where[name]) {
        edits.push({
          start: node.argument.literal.getStart(sf) + 1,
          end: node.argument.literal.getEnd() - 1,
          text: specFor(file, where[name]).replace(/^\.?\//, './'),
        });
        types += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (edits.length) {
    let out = text;
    for (const e of edits.sort((a, b) => b.start - a.start))
      out = out.slice(0, e.start) + e.text + out.slice(e.end);
    fs.writeFileSync(file, out);
    console.log(`  ${path.relative(repo, file)}: ${edits.length} edit(s)`);
  }
}
console.log(`dynamic import statements rewritten: ${statements}, inline type imports: ${types}`);
