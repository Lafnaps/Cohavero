// AST-based UI i18n coverage check. Run from tests/ with node --import tsx --test.
// All value literals are candidates, including indirect helpers, local arrays, and
// template fragments. Regex tokens, comments, and type-only strings are not UI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';

const requireTS = createRequire(import.meta.url);
const ts = requireTS('typescript');
type NodeLike = {
  kind: number;
  pos: number;
  end: number;
  text?: string;
  name?: NodeLike;
  left?: NodeLike;
  right?: NodeLike;
  operatorToken?: NodeLike;
  expression?: NodeLike;
  arguments?: NodeLike[];
  properties?: NodeLike[];
  initializer?: NodeLike;
  forEachChild(fn: (node: NodeLike) => void): unknown;
};
type Kinds = Record<string, number>;
type Input = {file: string; text: string};
type Hit = {file: string; line: number; column: number; area: string; value: string};

function parse(inputs: Input[], visit: (f: Input, node: NodeLike, k: Kinds) => void) {
  if (typeof ts.createSourceFile === 'function') {
    for (const f of inputs) {
      const sf = ts.createSourceFile(
        f.file,
        f.text,
        ts.ScriptTarget.Latest,
        true,
        f.file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      assert.equal(sf.parseDiagnostics.length, 0, f.file + ' syntax error');
      visit(f, sf, ts.SyntaxKind);
    }
    return;
  }
  // The pinned TS 7.0.2 root exports only version metadata. Use its actual
  // compiler Program in memory without opening the real project or any libs.
  const {API} = requireTS('typescript/unstable/sync');
  const {SyntaxKind} = requireTS('typescript/unstable/ast');
  const {createVirtualFileSystem} = requireTS('typescript/unstable/fs');
  const prefix = '/coverage/';
  const config = prefix + 'tsconfig.json';
  const files = Object.fromEntries(inputs.map((f) => [prefix + f.file, f.text]));
  files[config] = JSON.stringify({
    compilerOptions: {noLib: true, noResolve: true, types: [], jsx: 'preserve'},
    files: inputs.map((f) => f.file),
  });
  const api = new API({fs: createVirtualFileSystem(files)});
  try {
    const snap = api.updateSnapshot({openProjects: [config]});
    const program = snap.getProjects()[0].program;
    for (const f of inputs) {
      const name = prefix + f.file;
      const sf = program.getSourceFile(name);
      assert.ok(sf, 'Compiler skipped ' + f.file);
      const diagnostics = program.getSyntacticDiagnostics(name);
      assert.equal(diagnostics.length, 0, f.file + ' syntax ' + diagnostics[0]?.messageText);
      visit(f, sf, SyntaxKind);
    }
  } finally {
    api.close();
  }
}

// Only exact language-metadata lines (Russian autonym and RU search normalization)
// are permitted inside ui/i18n/ outside ui/i18n/locales/ru/. Outside ui/i18n/, zero
// Cyrillic literals are allowed.
const cp = (...codes: number[]) => String.fromCodePoint(...codes);
const RU_AUTONYM = cp(0x0420, 0x0443, 0x0441, 0x0441, 0x043a, 0x0438, 0x0439);
const RU_YO = cp(0x0451);
const RU_YE = cp(0x0435);

function allowed(_file: string, v: string, _node: NodeLike, parents: NodeLike[], k: Kinds, src: string) {
  const p = parents.at(-1);
  if (!p) return false;
  const raw = (n?: NodeLike) => (n ? src.slice(n.pos, n.end).trim() : '');
  if (v === RU_AUTONYM) return true;
  if (
    p.kind === k.CallExpression &&
    ['replace', 'replaceAll'].includes(p.expression?.name?.text ?? '') &&
    (p.arguments?.[0]?.text === RU_YO || raw(p.arguments?.[0]) === `/${RU_YO}/g`) &&
    p.arguments?.[1]?.text === RU_YE &&
    (v === RU_YO || v === RU_YE)
  ) {
    return true;
  }
  return false;
}

function scan(inputs: Input[]) {
  const hits: Hit[] = [];
  parse(inputs, ({file, text}, sf, k) => {
    const parents: NodeLike[] = [];
    const literals = new Set([
      k.StringLiteral,
      k.NoSubstitutionTemplateLiteral,
      k.TemplateHead,
      k.TemplateMiddle,
      k.TemplateTail,
      k.JsxText,
      k.JsxTextAllWhiteSpaces,
    ]);
    const lines = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') lines.push(i + 1);
    function walk(n: NodeLike): void {
      if ([k.LiteralType, k.ImportDeclaration, k.ExportDeclaration].includes(n.kind)) return;
      if (literals.has(n.kind)) {
        const value = (n.text ?? text.slice(n.pos, n.end)).trim();
        if (/\p{Script=Cyrillic}/u.test(value) && !allowed(file, value, n, parents, k, text)) {
          const attr = parents.findLast((a) => a.kind === k.JsxAttribute);
          const area = attr
            ? '@' + attr.name?.text
            : n.kind === k.JsxText
              ? 'JSXText'
              : parents.some((a) => a.kind === k.JsxExpression)
                ? 'JSXExpression'
                : 'value';
          const start = n.pos + (text.slice(n.pos, n.end).search(/\S/) + 1 || 1) - 1;
          const i = lines.findLastIndex((offset) => offset <= start);
          hits.push({file, line: i + 1, column: start - lines[i] + 1, area, value});
        }
      }
      parents.push(n);
      n.forEachChild(walk);
      parents.pop();
    }
    walk(sf);
  });
  return hits;
}

test('coverage detects JSX, visible attributes, helpers, templates, and Cyrillic escapes', () => {
  const w1 = cp(0x041e, 0x0448, 0x0438, 0x0431, 0x043a, 0x0430);
  const w2 = cp(0x0414, 0x0430);
  const w3 = cp(0x041d, 0x0435, 0x0442);
  const w4 = cp(0x041f, 0x043e, 0x0438, 0x0441, 0x043a);
  const w5 = cp(0x0424, 0x043e, 0x0442, 0x043e);
  const w6 = cp(0x041f, 0x0440, 0x0438, 0x0432, 0x0435, 0x0442);
  const w7 = cp(0x041e, 0x0442, 0x043a, 0x0440, 0x044b, 0x0442, 0x044c);
  const w8 = cp(0x0428, 0x0430, 0x0433);
  const w9 = cp(0x0416);
  const w10 = cp(0x041d, 0x043e, 0x0432, 0x0430, 0x044f);
  const escZh = '\\u' + '0416';
  const text = [
    '// Comment example',
    `const screen=<p aria-label="${w1}" title={ok?"${w2}":"${w3}"} placeholder="${w4}" alt="${w5}">`,
    `  ${w6} {ok && "${w7}"}{/* Note */}</p>;`,
    `function helper(){return {label:\`${w8} \${n}\`, other:"${escZh}"}}`,
    `const label=()=>"${w10}";`,
  ].join('\n');
  const hits = scan([{file: 'main.tsx', text}]);
  assert.deepEqual(
    hits.map((h) => h.value),
    [w1, w2, w3, w4, w5, w6, w7, w8, w9, w10],
  );
  assert.deepEqual(
    hits.slice(0, 7).map((h) => h.area),
    ['@aria-label', '@title', '@title', '@placeholder', '@alt', 'JSXText', 'JSXExpression'],
  );
  assert.equal(hits[0].line, 2);
});

test('coverage allows only autonym and RU search normalization metadata', () => {
  const clean = [
    {file: 'help-search.ts', text: `/* Comment */ const x=s.replaceAll("${RU_YO}","${RU_YE}"), y="${RU_AUTONYM}";`},
    {file: 'harness-v2.tsx', text: 'const e=<pre>{preview.appendText}</pre>;'},
  ];
  assert.deepEqual(scan(clean), []);
  const cyrSample = cp(0x0422, 0x0435, 0x0441, 0x0442);
  assert.equal(
    scan([
      {file: 'usability.tsx', text: `const x=<b title="${cyrSample}"/>;`},
      {file: 'activity-state.ts', text: `function label(){return "${cyrSample}"}`},
      {file: 'main.tsx', text: `const x={title:"${cyrSample}"};`},
    ]).length,
    3,
  );
});

test('UI outside i18n has zero Cyrillic literals', (t) => {
  const root = path.resolve(import.meta.dirname, '../ui');
  function list(dir: string): Input[] {
    return fs.readdirSync(dir, {withFileTypes: true}).flatMap((e) => {
      const absolute = path.join(dir, e.name);
      const file = path.relative(root, absolute).split(path.sep).join('/');
      if (e.isDirectory()) return file === 'i18n' ? [] : list(absolute);
      if (!e.isFile() || !/\.(ts|tsx)$/.test(file) || /\.test\.tsx?$/.test(file)) return [];
      return [{file, text: fs.readFileSync(absolute, 'utf8')}];
    });
  }
  const sources = list(root).sort((a, b) => a.file.localeCompare(b.file, 'en'));
  assert.ok(sources.some((s) => s.file === 'main.tsx') && sources.some((s) => s.file === 'activity-state.ts'));
  const hits = scan(sources);
  t.diagnostic(sources.length + ' sources, ' + hits.length + ' Cyrillic literals');
  const limit = process.env.AW_I18N_ALL === '1' ? hits.length : 50;
  assert.equal(
    hits.length,
    0,
    hits
      .slice(0, limit)
      .map((h) => 'ui/' + h.file + ':' + h.line + ':' + h.column + ' ' + h.area + ' ' + JSON.stringify(h.value.slice(0, 120)))
      .join('\n') + (hits.length > limit ? '\nAW_I18N_ALL=1 for all findings' : ''),
  );
});
