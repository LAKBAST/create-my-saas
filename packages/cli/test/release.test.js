import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { addEntries, entryFor, isPublished, prepare, pullRequestBody, releaseNotes } from '../../../.github/scripts/release.mjs';

const compare = 'https://github.com/LAKBAST/create-my-saas/compare/';
const manifest = 'templates/backend/fastapi-starter/template.manifest.json';
const source = 'templates/backend/fastapi-starter/src/app.py';

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), 'create-my-saas-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const commit = (subject, body = '') => {
    git('add', '-A');
    git('commit', '-q', '-m', subject, ...(body ? ['-m', body] : []));
  };
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
  git('init', '-q');
  write('package.json', json({ name: 'x', version: '1.0.0' }));
  write('packages/cli/package.json', json({ name: 'x', version: '1.0.0' }));
  write(manifest, json({ id: 'backend:fastapi', version: '0.2.0' }));
  write('templates/frontend/astro-starter/template.manifest.json', json({ id: 'frontend:astro', version: '0.3.0' }));
  write(source, 'a = 1\n');
  write('CHANGELOG.md', `# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\n- First.\n\n[Unreleased]: ${compare}v1.0.0...HEAD\n[1.0.0]: ${compare}v0.9.0...v1.0.0\n`);
  commit('chore: Release v1.0.0');
  git('tag', 'v1.0.0');
  const release = (level) => prepare(root, { level, date: '2026-02-03' });
  return { root, git, write, read, commit, release };
}

test('a published change without changelog text becomes a patch release', (t) => {
  const { write, read, commit, release } = repository(t);
  write(source, 'a = 2\n');
  commit('Merge pull request #7 from LAKBAST/nexo-task/abc', 'Nexo-9 · Falta un índice');
  const result = release();
  assert.equal(result.version, '1.0.1');
  assert.equal(JSON.parse(read('package.json')).version, '1.0.1');
  assert.equal(JSON.parse(read('packages/cli/package.json')).version, '1.0.1');
  assert.equal(JSON.parse(read(manifest)).version, '0.2.1');
  assert.equal(JSON.parse(read('templates/frontend/astro-starter/template.manifest.json')).version, '0.3.0');
  assert.equal(read('CHANGELOG.md'), `# Changelog\n\n## [Unreleased]\n\n## [1.0.1] - 2026-02-03\n\n### Fixed\n\n- Falta un índice (#7).\n\n### Changed\n\n- Plantillas y extensiones: FastAPI 0.2.1.\n\n## [1.0.0] - 2026-01-01\n\n- First.\n\n[Unreleased]: ${compare}v1.0.1...HEAD\n[1.0.1]: ${compare}v1.0.0...v1.0.1\n[1.0.0]: ${compare}v0.9.0...v1.0.0\n`);
  assert.match(pullRequestBody(result), /Revisa estas entradas[\s\S]*Falta un índice \(#7\)/);
});

test('written changelog text is kept and not repeated', (t) => {
  const { write, read, commit, release } = repository(t);
  write(source, 'a = 2\n');
  write('CHANGELOG.md', read('CHANGELOG.md').replace('## [Unreleased]\n', '## [Unreleased]\n\n### Added\n\n- Escrito a mano.\n'));
  commit('Merge pull request #8 from LAKBAST/x', 'feat: Título de la PR');
  const result = release();
  assert.equal(result.version, '1.1.0');
  assert.deepEqual(result.generated, []);
  assert.match(result.body, /^### Added\n\n- Escrito a mano\.\n\n### Changed/);
  assert.doesNotMatch(result.body, /Título de la PR/);
});

test('a manifest version that was already raised is not raised again', (t) => {
  const { write, read, commit, release } = repository(t);
  write(source, 'a = 2\n');
  write(manifest, read(manifest).replace('0.2.0', '0.3.0'));
  commit('fix(fastapi): Corregir algo (#9)');
  const result = release();
  assert.equal(JSON.parse(read(manifest)).version, '0.3.0');
  assert.match(result.body, /- FastAPI: Corregir algo \(#9\)\.[\s\S]*FastAPI 0\.3\.0/);
});

test('nothing is prepared without publishable changes or during a release', (t) => {
  const { git, write, commit, release } = repository(t);
  write('docs/guide.md', 'x\n');
  write('templates/backend/fastapi-starter/README.md', 'x\n');
  write('templates/backend/fastapi-starter/tests/test_app.py', 'x\n');
  commit('fix: Solo documentación y pruebas');
  assert.equal(release().changed, false);
  write(source, 'a = 2\n');
  commit('chore: Ordenar');
  assert.match(release().reason, /internal/);
  assert.equal(git('status', '--porcelain'), '');
  git('tag', '-d', 'v1.0.0');
  assert.match(release().reason, /in progress/);
});

test('the level can be forced', (t) => {
  const { write, commit, release } = repository(t);
  write(source, 'a = 2\n');
  commit('fix: Algo');
  assert.throws(() => release('huge'), /Unknown release level/);
  assert.equal(release('major').version, '2.0.0');
});

test('entries, published files and notes are recognised', () => {
  assert.equal(entryFor('ci: Algo (#1)', ''), null);
  assert.deepEqual(entryFor('Texto libre (#2)', ''), { section: 'Changed', text: '- Texto libre (#2).' });
  assert.equal(isPublished('packages/cli/src/cli.js'), true);
  assert.equal(isPublished('packages/cli/test/cli.test.js'), false);
  assert.equal(addEntries('### Fixed\n\n- Uno.\n\n### Added\n\n- Dos.', [{ section: 'Fixed', text: '- Tres.' }]), '### Fixed\n\n- Uno.\n- Tres.\n\n### Added\n\n- Dos.');
  const changelog = readFileSync(new URL('../../../CHANGELOG.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
  assert.ok(releaseNotes(changelog, version).length > 0);
  assert.throws(() => releaseNotes(changelog, '0.0.1'), /no section/);
});
