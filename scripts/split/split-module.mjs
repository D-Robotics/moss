/**
 * Split a TypeScript module by top-level declaration.
 *
 *   node split-module.mjs <repo> <typescript.js> <source.ts> <plan.json>
 *
 * plan.json: { "<target.ts>": { "header": "optional first line", "decls": ["name", ...] }, ... }
 * Targets are relative to the source file's directory. Declarations not listed
 * stay in the source. Each target (the source included) gets exactly the
 * imports its declarations reference: the source file's own imports, plus the
 * declarations that moved to sibling files. A declaration another file needs
 * is exported where it lives. A cycle between targets is an error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const [sourceRel, planFile] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const ts = require('typescript');
const repo = path.resolve(import.meta.dirname, '../..');
const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
const sourceAbs = path.join(repo, sourceRel);
const dir = path.dirname(sourceAbs);
const sourceName = path.basename(sourceRel);
const text = fs.readFileSync(sourceAbs, 'utf8');
const sf = ts.createSourceFile(sourceAbs, text, ts.ScriptTarget.Latest, true);

const nameOf = (s) => {
  if (
    (ts.isFunctionDeclaration(s) ||
      ts.isClassDeclaration(s) ||
      ts.isInterfaceDeclaration(s) ||
      ts.isTypeAliasDeclaration(s) ||
      ts.isEnumDeclaration(s) ||
      ts.isModuleDeclaration(s)) &&
    s.name
  )
    return [s.name.text];
  if (ts.isVariableStatement(s))
    return s.declarationList.declarations.map((d) =>
      ts.isIdentifier(d.name) ? d.name.text : d.name.getText(sf)
    );
  return [];
};
const isTypeDecl = (s) => ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s);

// ---- imports of the source
const imports = new Map(); // local name -> { mod, typeOnly, style: 'default'|'named' }
const sideEffects = [];
for (const s of sf.statements) {
  if (!ts.isImportDeclaration(s)) continue;
  const mod = s.moduleSpecifier.text;
  if (!s.importClause) {
    sideEffects.push(`import '${mod}';`);
    continue;
  }
  const clause = s.importClause;
  if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))
    throw new Error(`namespace import not supported: ${clause.getText(sf)}`);
  if (clause.name)
    imports.set(clause.name.text, {
      mod,
      typeOnly: !!clause.isTypeOnly,
      style: 'default',
      imported: clause.name.text,
    });
  const nb = clause.namedBindings;
  if (nb && ts.isNamedImports(nb))
    for (const e of nb.elements)
      imports.set(e.name.text, {
        mod,
        typeOnly: !!clause.isTypeOnly || e.isTypeOnly,
        style: 'named',
        imported: e.propertyName?.text ?? e.name.text,
      });
}

// ---- statements
const stmts = [];
let cursor = 0;
for (const s of sf.statements) {
  if (ts.isImportDeclaration(s)) {
    cursor = s.getEnd();
    continue;
  }
  const names = nameOf(s);
  // A statement that declares nothing (a module-level call) is addressed by its line.
  if (names.length === 0 && !ts.isExportDeclaration(s))
    names.push('@' + (sf.getLineAndCharacterOfPosition(s.getStart(sf)).line + 1));
  const lead = text.slice(cursor, s.getStart(sf));
  const exported = (ts.canHaveModifiers(s) ? (ts.getModifiers(s) ?? []) : []).some(
    (m) => m.kind === ts.SyntaxKind.ExportKeyword
  );
  let target = sourceName;
  stmts.push({
    names,
    lead,
    body: text.slice(s.getStart(sf), s.getEnd()),
    exported,
    isType: isTypeDecl(s),
    target,
    start: s.getStart(sf),
    end: s.getEnd(),
  });
  cursor = s.getEnd();
}
// resolve targets
const declTarget = new Map();
for (const [t, spec] of Object.entries(plan))
  for (const n of spec.decls) {
    if (declTarget.has(n)) throw new Error(`declaration listed twice: ${n}`);
    declTarget.set(n, t);
  }
for (const st of stmts) {
  const ts_ = new Set(st.names.map((n) => declTarget.get(n) ?? sourceName));
  if (ts_.size > 1)
    throw new Error(
      `one statement declares names planned for different files: ${st.names.join(', ')}`
    );
  if (!ts_.size) {
    if (st.names.length) throw new Error(`statement without a plan has unnamed declarations`);
    continue;
  }
  st.target = [...ts_][0];
}
for (const n of declTarget.keys())
  if (!stmts.some((st) => st.names.includes(n)))
    throw new Error(`plan names a declaration that does not exist: ${n}`);

// ---- reference scan
const isDeclName = (node) => {
  const p = node.parent;
  return (
    !!p &&
    p.name === node &&
    (ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isBindingElement(p) ||
      ts.isFunctionDeclaration(p) ||
      ts.isClassDeclaration(p) ||
      ts.isInterfaceDeclaration(p) ||
      ts.isTypeAliasDeclaration(p) ||
      ts.isEnumDeclaration(p) ||
      ts.isImportSpecifier(p) ||
      ts.isExportSpecifier(p) ||
      ts.isImportClause(p) ||
      ts.isNamespaceImport(p) ||
      ts.isTypeParameterDeclaration(p) ||
      ts.isEnumMember(p) ||
      ts.isGetAccessor(p) ||
      ts.isSetAccessor(p))
  );
};
const isPropName = (node) => {
  const p = node.parent;
  return (
    p &&
    ((ts.isPropertyAccessExpression(p) && p.name === node) ||
      (ts.isPropertyAssignment(p) && p.name === node) ||
      (ts.isPropertySignature(p) && p.name === node) ||
      (ts.isPropertyDeclaration(p) && p.name === node) ||
      (ts.isMethodDeclaration(p) && p.name === node) ||
      (ts.isMethodSignature(p) && p.name === node))
  );
};
const declNames = new Map();
for (const st of stmts) for (const n of st.names) declNames.set(n, st);
function scan(st) {
  const imp = new Set(),
    decls = new Set();
  const visit = (node) => {
    if (ts.isIdentifier(node) && !isDeclName(node) && !isPropName(node)) {
      if (imports.has(node.text)) imp.add(node.text);
      else if (declNames.has(node.text) && !st.names.includes(node.text)) decls.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(st.node);
  return { imp: [...imp], decls: [...decls] };
}
for (const st of stmts) {
  st.node = sf.statements.find((s) => s.getStart(sf) === st.start && !ts.isImportDeclaration(s));
  Object.assign(st, scan(st));
}

// ---- assemble targets
const targets = new Map([[sourceName, { header: plan[sourceName]?.header ?? '', stmts: [] }]]);
for (const st of stmts) {
  if (!targets.has(st.target))
    targets.set(st.target, { header: plan[st.target].header ?? '', stmts: [] });
  targets.get(st.target).stmts.push(st);
}
const edges = [];
for (const [t, info] of targets) {
  const need = new Map(); // module -> Map(name -> typeOnly)
  const add = (mod, name, typeOnly) => {
    if (!need.has(mod)) need.set(mod, new Map());
    const m = need.get(mod);
    m.set(name, (m.get(name) ?? true) && typeOnly);
  };
  for (const st of info.stmts)
    for (const n of st.imp) add(imports.get(n).mod, n, imports.get(n).typeOnly);
  for (const st of info.stmts)
    for (const n of st.decls) {
      const other = declNames.get(n);
      if (other.target === t) continue;
      if (!other.exported && !other.names[0].startsWith('@')) other.needsExport = true;
      const typeOnly = other.isType;
      add(`./${other.target.replace(/\.tsx?$/, '.js')}`, n, typeOnly);
      edges.push([t, other.target]);
    }
  info.need = need;
}
// cycle check
const adj = new Map();
for (const [a, b] of edges) {
  if (a === b) continue;
  if (!adj.has(a)) adj.set(a, new Set());
  adj.get(a).add(b);
}
const state = new Map();
const visitCycle = (n, stack) => {
  if (state.get(n) === 1)
    throw new Error(`cycle between split files: ${[...stack, n].join(' -> ')}`);
  if (state.get(n) === 2) return;
  state.set(n, 1);
  for (const m of adj.get(n) ?? []) visitCycle(m, [...stack, n]);
  state.set(n, 2);
};
for (const t of adj.keys()) visitCycle(t, []);

const rank = (mod) =>
  mod.startsWith('node:') ? 0 : mod.startsWith('@rdk-moss/') ? 1 : mod.startsWith('.') ? 3 : 2;
for (const [t, info] of targets) {
  const lines = [];
  if (info.header) {
    const oneLine = `/** ${info.header} */`;
    lines.push(oneLine.length <= 100 ? oneLine : `/**\n * ${info.header}\n */`);
  }
  const mods = [...info.need.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  let lastRank = -1;
  for (const mod of mods) {
    if (rank(mod) !== lastRank && lines.length) lines.push('');
    lastRank = rank(mod);
    const entries = [...info.need.get(mod).entries()];
    const defaults = entries.filter(
      ([n]) => imports.get(n)?.style === 'default' && !info.need.get(mod).get(n)
    );
    const named = entries.filter(
      ([n]) => !(imports.get(n)?.style === 'default' && !info.need.get(mod).get(n))
    );
    for (const [n] of defaults) lines.push(`import ${n} from '${mod}';`);
    if (named.length) {
      const allTypes = named.every(([, ty]) => ty);
      const body = named
        .map(([n, ty]) => {
          const spec = imports.get(n);
          const text = spec && spec.imported !== n ? `${spec.imported} as ${n}` : n;
          return allTypes ? text : ty ? `type ${text}` : text;
        })
        .join(', ');
      lines.push(`import ${allTypes ? 'type ' : ''}{ ${body} } from '${mod}';`);
    }
  }
  if (t === sourceName) for (const se of sideEffects) lines.push(se);
  lines.push('');
  for (const st of info.stmts) {
    const lead = st.lead.replace(/^\n+/, '');
    let body = st.body;
    if (st.needsExport && !st.exported) body = `export ${body}`;
    else if (st.needsExport && st.exported && /^export default/.test(body))
      throw new Error(`default export needed elsewhere: ${st.names}`);
    lines.push(lead + body, '');
  }
  const abs = path.join(dir, t);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(
    abs,
    lines
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/\n+$/, '\n')
  );
  console.log(
    `  ${path.relative(repo, abs)}: ${info.stmts.length} declarations, ${mods.length} import lines`
  );
}

// ---- rewrite the files that imported the source, so nothing is re-exported for them
if (process.env.REWRITE_IMPORTERS !== '0') {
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
  const sourceTs = sourceAbs.replace(/\.tsx?$/, '');
  const resolvesToSource = (fromFile, spec) => {
    if (!spec.startsWith('.')) return false;
    const base = path.resolve(path.dirname(fromFile), spec).replace(/\.js$/, '');
    return base === sourceTs;
  };
  let rewritten = 0;
  for (const file of roots.flatMap((d) => walk(path.join(repo, d)))) {
    if (
      file === sourceAbs ||
      (path.dirname(file) === dir && targets.has(path.basename(file)) && file !== sourceAbs)
    ) {
      // generated targets already carry correct imports; skip only files this run wrote
    }
    const ftext = fs.readFileSync(file, 'utf8');
    const fsf = ts.createSourceFile(file, ftext, ts.ScriptTarget.Latest, true);
    const edits = [];
    for (const s of fsf.statements) {
      if (!ts.isImportDeclaration(s) || !resolvesToSource(file, s.moduleSpecifier.text)) continue;
      const clause = s.importClause;
      if (
        !clause ||
        clause.name ||
        (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))
      )
        throw new Error(
          `cannot rewrite ${file}:${fsf.getLineAndCharacterOfPosition(s.getStart(fsf)).line + 1}: default or namespace import of the split module`
        );
      const groups = new Map(); // target -> [{spec, typeOnly}]
      for (const e of clause.namedBindings.elements) {
        const imported = e.propertyName?.text ?? e.name.text;
        const target = declTarget.get(imported) ?? sourceName;
        if (!groups.has(target)) groups.set(target, []);
        groups.get(target).push({
          spec: imported !== e.name.text ? `${imported} as ${e.name.text}` : e.name.text,
          typeOnly: !!clause.isTypeOnly || e.isTypeOnly,
        });
      }
      const stmtsOut = [];
      for (const [target, items] of groups) {
        let rel = path
          .relative(path.dirname(file), path.join(dir, target))
          .split(path.sep)
          .join('/')
          .replace(/\.tsx?$/, '.js');
        if (!rel.startsWith('.')) rel = `./${rel}`;
        const allTypes = items.every((i) => i.typeOnly);
        const body = items
          .map((i) => (allTypes ? i.spec : i.typeOnly ? `type ${i.spec}` : i.spec))
          .join(', ');
        stmtsOut.push(`import ${allTypes ? 'type ' : ''}{ ${body} } from '${rel}';`);
      }
      edits.push({ start: s.getStart(fsf), end: s.getEnd(), text: stmtsOut.join('\n') });
    }
    if (edits.length) {
      let out = ftext;
      for (const e of edits.sort((a, b) => b.start - a.start))
        out = out.slice(0, e.start) + e.text + out.slice(e.end);
      fs.writeFileSync(file, out);
      rewritten += edits.length;
    }
  }
  console.log(`  import statements rewritten in other files: ${rewritten}`);
}
