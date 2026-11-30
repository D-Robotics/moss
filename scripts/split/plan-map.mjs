/**
 * Name map for the split tools: where every top-level declaration of the
 * source will be importable from, and the source's own imports.
 *
 *   node scripts/split/plan-map.mjs <source.ts> <plan.json>
 *
 * Prints JSON: { "Name": "module specifier", "Type": "type:./x.js", ... },
 * each specifier written as a file next to the source would write it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const repo = path.resolve(import.meta.dirname, '../..');
const [sourceRel, planFile] = process.argv.slice(2);
const sourceAbs = path.join(repo, sourceRel);
const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
const source = ts.createSourceFile(
  sourceAbs,
  fs.readFileSync(sourceAbs, 'utf8'),
  ts.ScriptTarget.Latest,
  true
);
const stay = `./${path.basename(sourceRel).replace(/\.tsx?$/, '.js')}`;
const typeOnly = (statement) =>
  ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement);
const isExport = (statement) =>
  (ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
  );

const map = {};
for (const statement of source.statements) {
  if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
  const clause = statement.importClause;
  if (clause.name) continue; // a default import keeps its local name; the tools re-emit it
  for (const element of clause.namedBindings?.elements ?? []) {
    map[element.name.text] =
      `${clause.isTypeOnly || element.isTypeOnly ? 'type:' : ''}${statement.moduleSpecifier.text}`;
  }
}
const planned = new Map(); // name -> target
for (const [target, spec] of Object.entries(plan)) {
  for (const name of spec.decls ?? []) {
    if (!name.startsWith('@')) planned.set(name, `./${target.replace(/\.tsx?$/, '.js')}`);
  }
}
for (const statement of source.statements) {
  const names = [];
  if (
    (ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement)) &&
    statement.name
  ) {
    names.push(statement.name.text);
  } else if (ts.isVariableStatement(statement)) {
    names.push(
      ...statement.declarationList.declarations.map((d) =>
        ts.isIdentifier(d.name) ? d.name.text : d.name.getText(source)
      )
    );
  }
  for (const name of names) {
    if (name.startsWith('@')) continue;
    map[name] =
      `${isExport(statement) && typeOnly(statement) ? 'type:' : ''}${planned.get(name) ?? stay}`;
  }
}
process.stdout.write(JSON.stringify(map));
