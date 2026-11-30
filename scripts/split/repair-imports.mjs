/**
 * Repair the imports of the given files from the compiler's own diagnostics:
 * a name it reports as unused is dropped, a name it cannot find is imported
 * from where the split took it. Repeats until the files are clean.
 *
 *   node repair-imports.mjs <repo> <typescript.js> <map.json> <file>...
 *
 * map.json: { "Name": "module specifier as written from the file's directory", ... }
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const [mapFile, ...files] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const ts = require('typescript');
const repo = path.resolve(import.meta.dirname, '../..');
const where = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
const typeNames = new Set(
  Object.entries(where)
    .filter(([, v]) => v.startsWith('type:'))
    .map(([k]) => k)
);
const moduleOf = (name) => where[name]?.replace(/^type:/, '');
const cfgPath = path.join(repo, 'tsconfig.json');
const cfg = ts.readConfigFile(cfgPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, repo);
const fileSet = new Set(files.map((f) => path.resolve(repo, f)));
for (let round = 0; round < 8; round += 1) {
  const program = ts.createProgram([...fileSet], { ...parsed.options, noEmit: true });
  const diags = ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file && fileSet.has(path.resolve(d.file.fileName)));
  if (diags.length === 0) {
    console.log(`clean after ${round} repair round(s)`);
    process.exit(0);
  }
  const drop = new Map(); // file -> Set(name)
  const add = new Map(); // file -> Set(name)
  const dropAll = new Map(); // file -> Set(line)
  const markType = new Map(); // file -> Set(name)
  let other = 0;
  for (const d of diags) {
    const file = path.resolve(d.file.fileName);
    const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
    if ([6133, 6192, 6196, 6191].includes(d.code)) {
      const m = msg.match(/'([^']+)'/);
      if (m && !/All imports/.test(msg)) {
        if (!drop.has(file)) drop.set(file, new Set());
        drop.get(file).add(m[1]);
      } else if (/All imports in import declaration/.test(msg)) {
        if (!dropAll.has(file)) dropAll.set(file, new Set());
        dropAll.get(file).add(d.file.getLineAndCharacterOfPosition(d.start).line + 1);
      } else other += 1;
    } else if (d.code === 1484 || d.code === 1483) {
      const m = msg.match(/'([^']+)'/);
      if (m) {
        if (!markType.has(file)) markType.set(file, new Set());
        markType.get(file).add(m[1]);
      } else other += 1;
    } else if (d.code === 2304 || d.code === 2552) {
      const m = msg.match(/Cannot find name '([^']+)'/);
      if (m && moduleOf(m[1])) {
        if (!add.has(file)) add.set(file, new Set());
        add.get(file).add(m[1]);
      } else other += 1;
    } else other += 1;
  }
  if (drop.size === 0 && add.size === 0 && dropAll.size === 0 && markType.size === 0) {
    console.log(`unrepairable diagnostics: ${other}`);
    for (const d of diags.slice(0, 12))
      console.log(
        `  ${path.relative(repo, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1} TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ').slice(0, 120)}`
      );
    process.exit(1);
  }
  for (const file of new Set([
    ...drop.keys(),
    ...add.keys(),
    ...dropAll.keys(),
    ...markType.keys(),
  ])) {
    let text = fs.readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const edits = [];
    for (const s of sf.statements) {
      if (
        ts.isImportDeclaration(s) &&
        dropAll.get(file)?.has(sf.getLineAndCharacterOfPosition(s.getStart(sf)).line + 1)
      ) {
        edits.push({ start: s.getFullStart(), end: s.getEnd(), text: '' });
        continue;
      }
      if (
        !ts.isImportDeclaration(s) ||
        !s.importClause?.namedBindings ||
        !ts.isNamedImports(s.importClause.namedBindings)
      )
        continue;
      const clause = s.importClause;
      const mod = s.moduleSpecifier.text;
      const keep = [];
      for (const e of clause.namedBindings.elements) {
        const local = e.name.text;
        const dropIt = drop.get(file)?.has(local) && !add.get(file)?.has(local);
        if (dropIt) continue;
        const spec = e.getText(sf);
        keep.push(
          markType.get(file)?.has(local) && !spec.startsWith('type ') ? `type ${spec}` : spec
        );
      }
      // add: names whose home is this module
      for (const name of add.get(file) ?? [])
        if (moduleOf(name) === mod) keep.push(typeNames.has(name) ? `type ${name}` : name);
      if (keep.length === 0) {
        edits.push({ start: s.getFullStart(), end: s.getEnd(), text: '' });
        continue;
      }
      const allTypes = keep.every((k) => k.startsWith('type '));
      const body = keep.map((k) => (allTypes ? k.replace(/^type /, '') : k)).join(', ');
      const textOut = `import ${allTypes ? 'type ' : ''}{ ${body} } from '${mod}';`;
      edits.push({ start: s.getStart(sf), end: s.getEnd(), text: textOut });
    }
    // names to add whose module has no import statement yet
    const mods = new Set(
      edits
        .filter((e) => e.text)
        .map((e) => e.text.match(/from '([^']+)'/)?.[1])
        .filter(Boolean)
    );
    for (const name of add.get(file) ?? []) {
      const mod = moduleOf(name);
      if (mods.has(mod)) continue;
      const type = typeNames.has(name);
      edits.push({
        start: sf.statements.find((s) => !ts.isImportDeclaration(s))?.getStart(sf) ?? 0,
        end: sf.statements.find((s) => !ts.isImportDeclaration(s))?.getStart(sf) ?? 0,
        text: `import ${type ? 'type ' : ''}{ ${name} } from '${mod}';\n`,
      });
      mods.add(mod);
    }
    for (const e of edits.sort((a, b) => b.start - a.start))
      text = text.slice(0, e.start) + e.text + text.slice(e.end);
    fs.writeFileSync(file, text);
  }
  console.log(
    `round ${round + 1}: drop ${[...drop.values()].reduce((n, s) => n + s.size, 0)}, add ${[...add.values()].reduce((n, s) => n + s.size, 0)}, whole statements ${[...dropAll.values()].reduce((n, s) => n + s.size, 0)}, to type imports ${[...markType.values()].reduce((n, s) => n + s.size, 0)}`
  );
}
console.log('gave up after 8 rounds');
process.exit(1);
