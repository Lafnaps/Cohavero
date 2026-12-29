import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
// @ts-expect-error ESM .mjs script without .d.ts
import {ignoredLinkExclusions, scanDirectoryTree, scanGitRef, scanWorkingTree} from '../scripts/check-public-hygiene.mjs';
// @ts-expect-error ESM .mjs script without .d.ts
import {capture} from '../scripts/coverage-diff.mjs';

function makeTmpDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeText(root: string, rel: string, content: string) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, content, 'utf8');
}

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
}

function makeCleanPng() {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  return Buffer.concat([sig, chunk('IHDR', Buffer.alloc(13)), chunk('IEND', Buffer.alloc(0))]);
}

function makeDirtyPng() {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  return Buffer.concat([
    sig,
    chunk('IHDR', Buffer.alloc(13)),
    chunk('tEXt', Buffer.from('Software\0private-tool', 'utf8')),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Construct synthetic Cyrillic strings programmatically so this test file itself stays 100% ASCII.
const RU_WORD = String.fromCharCode(0x041f, 0x0440, 0x0438, 0x0432, 0x0435, 0x0442);
const RU_NATIVE = String.fromCharCode(0x0420, 0x0443, 0x0441, 0x0441, 0x043a, 0x0438, 0x0439);
const RU_BYTES =
  `['${String.fromCharCode(0x0411)}', '${String.fromCharCode(0x041a, 0x0411)}', ` +
  `'${String.fromCharCode(0x041c, 0x0411)}', '${String.fromCharCode(0x0413, 0x0411)}']`;
const EM_DASH = String.fromCharCode(0x2014);
const EN_DASH = String.fromCharCode(0x2013);

test('public hygiene gate passes on clean git repo with exact RU metadata allowlist and verified PNG', () => {
  const dir = makeTmpDir('cohavero-hygiene-clean-');
  try {
    git(dir, ['init', '-b', 'main']);
    writeText(dir, 'README.md', '# Sample Project\n\nClean English text without long dashes.\n');
    writeText(dir, 'src/index.ts', 'export const ready = true;\n');
    writeText(dir, 'ui/i18n/locales/ru/core.ts', `export const ru = { greeting: '${RU_WORD}' };\n`);
    writeText(dir, 'ui/i18n/registry.ts', `export const meta = {\n  nativeName: '${RU_NATIVE}',\n};\n`);
    writeText(dir, 'ui/i18n/format.ts', `export const units = {\n  ru: ${RU_BYTES},\n};\n`);
    fs.mkdirSync(path.join(dir, 'public/icons'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'public/icons/app.png'), makeCleanPng());

    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'Initial clean commit']);

    const res = scanGitRef(dir, 'HEAD', {checkDashes: true});
    assert.equal(res.ok, true, JSON.stringify(res.findings));
    assert.equal(res.stats.verifiedAssets.length, 1);
    assert.equal(res.stats.verifiedAssets[0].format, 'png');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('public hygiene gate catches Cyrillic, TS unicode escapes, long dashes, personal paths, secrets, and dirty binaries', () => {
  const dir = makeTmpDir('cohavero-hygiene-neg-');
  try {
    git(dir, ['init', '-b', 'main']);
    writeText(dir, 'src/cyrillic.ts', `// ${RU_WORD}\nexport const a = 1;\n`);
    const escPrefix = '\\u' + '04';
    writeText(dir, 'src/escaped.ts', `export const b = "${escPrefix}1f${escPrefix}40";\n`);
    writeText(dir, 'src/dash.ts', `// Bad style ${EM_DASH} em dash\nexport const c = 1;\n`);
    writeText(dir, 'src/paths.ts', 'const p1 = "C:\\\\Users\\\\alice\\\\data";\nconst p2 = "W:\\\\Work\\\\x";\n');
    writeText(dir, 'src/secret.ts', 'const tok = "ghp_' + 'A'.repeat(36) + '";\n');
    // Unpermitted extra Cyrillic line in registry.ts (must NOT be whitelisted wholesale)
    writeText(dir, 'ui/i18n/registry.ts', `// ${RU_WORD}\nexport const nativeName = '${RU_NATIVE}';\n`);
    fs.mkdirSync(path.join(dir, 'public'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'public/dirty.png'), makeDirtyPng());
    fs.writeFileSync(path.join(dir, 'public/dump.sqlite'), Buffer.from('SQLite format 3\0'));
    fs.writeFileSync(path.join(dir, 'public/unknown.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'Add synthetic violations']);

    const res = scanGitRef(dir, 'HEAD', {checkDashes: true});
    assert.equal(res.ok, false);
    const byKey = new Set(res.findings.map((f: any) => `${f.rule}:${f.path}`));
    assert.ok(byKey.has('cyrillic:src/cyrillic.ts'));
    assert.ok(byKey.has('cyrillic-escape:src/escaped.ts'));
    assert.ok(byKey.has('long-dash:src/dash.ts'));
    assert.ok(byKey.has('personal-win-user-path:src/paths.ts'));
    assert.ok(byKey.has('non-portable-drive-path:src/paths.ts'));
    assert.ok(byKey.has('secret-github-token:src/secret.ts'));
    assert.ok(byKey.has('cyrillic:ui/i18n/registry.ts'), 'only exact metadata line is allowlisted');
    assert.ok(byKey.has('png-hygiene:public/dirty.png'));
    assert.ok(byKey.has('forbidden-artifact-type:public/dump.sqlite'));
    assert.ok(byKey.has('unverified-binary:public/unknown.bin'));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('working tree inspects modified and untracked files, skips ignored artifacts and flags links', () => {
  const dir = makeTmpDir('cohavero-hygiene-tree-');
  try {
    git(dir, ['init', '-b', 'main']);
    writeText(dir, 'src/tracked.ts', '// Clean\n');
    writeText(dir, 'removed.ts', '// Clean\n');
    git(dir, ['add', 'src/tracked.ts', 'removed.ts']);
    fs.unlinkSync(path.join(dir, 'removed.ts'));
    writeText(dir, '.gitignore', 'dist/\nsrc/tracked.ts\n');
    writeText(dir, 'dist/artifact.gz', 'ignored build output');
    const clean = scanWorkingTree(dir);
    assert.equal(clean.stats.mode, 'working-tree');
    assert.equal(clean.stats.skippedEntries, 1);
    assert.equal(clean.stats.scannedTextFiles, 2);
    assert.equal(clean.ok, true, JSON.stringify(clean.findings));
    const cli = capture(process.execPath, [
      path.resolve(import.meta.dirname, '../scripts/check-public-hygiene.mjs'), '--repo', dir, '--working-tree',
    ], dir);
    assert.equal(cli.exitCode, 0);
    assert.deepEqual(JSON.parse(cli.stdout), clean);
    assert.deepEqual(scanDirectoryTree(dir).findings, [
      {rule: 'forbidden-artifact-type', path: 'dist/artifact.gz', detail: '.gz'},
    ]);

    writeText(dir, 'src/tracked.ts', `// ${RU_WORD}\n`);
    writeText(dir, 'new file.ts', `// ${EM_DASH}\n`);
    fs.symlinkSync(path.join(dir, 'src'), path.join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const res = scanWorkingTree(dir, {checkDashes: true});
    assert.equal(res.ok, false);
    assert.deepEqual(new Set(res.findings), new Set([
      {rule: 'cyrillic', path: 'src/tracked.ts', line: 1},
      {rule: 'long-dash', path: 'new file.ts', line: 1},
      {rule: 'symlink-in-repo', path: 'linked'},
    ]));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('only explicitly allowed, ignored and wholly untracked root links can be excluded', () => {
  const temp = makeTmpDir('cohavero-hygiene-links-');
  try {
    const dir = path.join(temp, 'repo');
    const deps = path.join(temp, 'deps');
    const link = (name: string) => fs.symlinkSync(deps, path.join(dir, name), 'junction');
    const options = {allowIgnoredLinks: ['node_modules']};
    const exclusions = (tracked: string[]) => ignoredLinkExclusions(dir, tracked, options.allowIgnoredLinks);
    const reject = (name: string) => {
      const report = scanWorkingTree(dir, options);
      assert.equal(report.ok, false);
      assert.deepEqual(report.findings, [{rule: 'symlink-in-repo', path: name}]);
    };
    writeText(deps, 'outside.zip', 'must never be scanned');
    writeText(dir, '.gitignore', 'node_modules/\n');
    git(dir, ['init', '-q']);
    git(dir, ['add', '.gitignore']);
    link('node_modules');
    for (const mode of ['true', 'false']) {
      git(dir, ['config', 'core.symlinks', mode]);
      assert.deepEqual(exclusions([]), [':(exclude,top,literal)node_modules']);
      assert.deepEqual(exclusions(['node_modules']), []);
      assert.deepEqual(exclusions(['node_modules/tracked.ts']), []);
      const report = scanWorkingTree(dir, options);
      assert.equal(report.ok, true, JSON.stringify(report.findings));
      assert.equal(report.stats.totalEntries, 1);
      link('linked');
      reject('linked');
      fs.unlinkSync(path.join(dir, 'linked'));
      writeText(dir, '.gitignore', '!node_modules\n!node_modules/\n');
      assert.deepEqual(exclusions([]), []);
      reject('node_modules');
      writeText(dir, '.gitignore', 'node_modules/\n');
    }

    const cli = (...args: string[]) => capture(process.execPath, [
      path.resolve(import.meta.dirname, '../scripts/check-public-hygiene.mjs'), '--working-tree', ...args,
    ], dir);
    for (const name of ['', '.', '..', '../linked', 'a/b', 'a\\b', '*', 'x'.repeat(65)]) {
      assert.throws(() => scanWorkingTree(dir, {allowIgnoredLinks: [name]}), /Invalid ignored link name/);
    }
    assert.throws(() => scanWorkingTree(dir, {allowIgnoredLinks: 'node_modules'}), /array/);
    assert.equal(cli('--allow-ignored-link', '..').exitCode, 2);
    link('deps-2');
    writeText(dir, '.gitignore', 'node_modules/\ndeps-2/\n');
    const both = cli('--allow-ignored-link', 'node_modules', '--allow-ignored-link', 'deps-2');
    assert.equal(both.exitCode, 0);
    assert.equal(JSON.parse(both.stdout).stats.totalEntries, 1);
    fs.unlinkSync(path.join(dir, 'deps-2'));

    const blob = capture('git', ['hash-object', '-w', '.gitignore'], dir);
    assert.equal(blob.exitCode, 0);
    git(dir, ['update-index', '--add', '--cacheinfo', '120000', blob.stdout.trim(), 'node_modules']);
    reject('node_modules');
    fs.unlinkSync(path.join(dir, 'node_modules'));
    writeText(dir, 'node_modules', 'materialized link target');
    reject('node_modules');
    fs.unlinkSync(path.join(dir, 'node_modules'));
    link('node_modules');
    git(dir, ['update-index', '--force-remove', 'node_modules']);
    git(dir, ['update-index', '--add', '--cacheinfo', '100644', blob.stdout.trim(), 'node_modules/tracked.ts']);
    reject('node_modules');
    fs.unlinkSync(path.join(dir, 'node_modules'));
    writeText(dir, 'node_modules/tracked.ts', 'export {};');
    assert.deepEqual(exclusions([]), []);
    assert.equal(scanWorkingTree(dir, options).ok, true);
  } finally {
    fs.rmSync(temp, {recursive: true, force: true});
  }
});

test('public hygiene gate verifies manifest completeness in non-git directory scans', () => {
  const dir = makeTmpDir('cohavero-hygiene-manifest-');
  try {
    const tree = path.join(dir, 'unpacked');
    writeText(tree, 'README.md', '# Hello\n');
    writeText(tree, 'extra.txt', 'unexpected\n');
    const manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(['README.md', 'missing.txt']), 'utf8');

    const res = scanDirectoryTree(tree, {manifestPath});
    assert.equal(res.ok, false);
    const rules = new Set(res.findings.map((f: any) => `${f.rule}:${f.path}`));
    assert.ok(rules.has('manifest-missing-file:missing.txt'));
    assert.ok(rules.has('manifest-unexpected-file:extra.txt'));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Audit R1-13: check-dashes catches em and en dashes inside ru, ar, and zh-CN locale catalogs', () => {
  const dir = makeTmpDir('cohavero-hygiene-locale-dashes-');
  try {
    git(dir, ['init', '-b', 'main']);
    writeText(dir, 'ui/i18n/locales/ru/core.ts', `export const ru = { a: '${RU_WORD} ${EM_DASH} test' };\n`);
    writeText(dir, 'ui/i18n/locales/ar/core.ts', `export const ar = { a: '1${EN_DASH}64' };\n`);
    writeText(dir, 'ui/i18n/locales/zh-CN/core.ts', `export const zh = { a: 'A ${EM_DASH} B' };\n`);
    writeText(dir, 'ui/i18n/help-locales/ru.ts', `export const help = '${RU_WORD} ${EN_DASH} help';\n`);
    writeText(dir, 'ui/i18n/server-locales/ru.ts', `export const srv = '${RU_WORD} ${EM_DASH} srv';\n`);

    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'Add locale dash violations']);

    const res = scanGitRef(dir, 'HEAD', {checkDashes: true});
    assert.equal(res.ok, false);
    const byKey = new Set(res.findings.map((f: any) => `${f.rule}:${f.path}`));
    assert.ok(byKey.has('long-dash:ui/i18n/locales/ru/core.ts'));
    assert.ok(byKey.has('long-dash:ui/i18n/locales/ar/core.ts'));
    assert.ok(byKey.has('long-dash:ui/i18n/locales/zh-CN/core.ts'));
    assert.ok(byKey.has('long-dash:ui/i18n/help-locales/ru.ts'));
    assert.ok(byKey.has('long-dash:ui/i18n/server-locales/ru.ts'));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
