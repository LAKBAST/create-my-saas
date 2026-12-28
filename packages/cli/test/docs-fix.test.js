import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isPage, publishedVersions, publishFix } from '../../../.github/scripts/docs-fix.mjs';
import { prepare } from '../../../.github/scripts/release.mjs';

const script = fileURLToPath(new URL('../../../.github/scripts/docs-fix.mjs', import.meta.url));
const page = 'docs/guide.md';
const english = 'docs/en/guide.md';
const text = (first, last = 'End') => `# Guide\n\n${first}\n\nMiddle\n\nMore\n\n${last}\n`;

/** A clone with a local remote, v1.16.0 without English and v1.17.0 with it. */
function repository(t) {
  const base = mkdtempSync(join(tmpdir(), 'create-my-saas-docs-fix-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'clone');
  const run = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
  const git = (...args) => run(root, ...args);
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  run(base, 'init', '-q', '--bare', 'origin.git');
  run(base, 'clone', '-q', 'origin.git', 'clone');
  git('checkout', '-q', '-b', 'main');
  const release = (version) => {
    write('package.json', `${JSON.stringify({ version }, null, 2)}\n`);
    git('add', '-A');
    git('commit', '-q', '-m', `chore: Release v${version}`);
    git('tag', `v${version}`);
    git('push', '-q', 'origin', 'main', `v${version}`);
  };
  const pullRequest = (number, files, { merge = true } = {}) => {
    git('checkout', '-q', '-b', `pr-${number}`);
    for (const [path, content] of Object.entries(files)) {
      if (content === null) git('rm', '-q', path);
      else write(path, content);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'docs: Change');
    git('checkout', '-q', 'main');
    if (merge) git('merge', '-q', '--no-ff', '-m', `Merge pull request #${number} from LAKBAST/pr-${number}`, `pr-${number}`);
    git('push', '-q', 'origin', 'main');
  };
  const remote = (...args) => run(join(base, 'origin.git'), ...args);
  const branches = () => remote('for-each-ref', '--format=%(refname:short)', 'refs/heads/docs-fixes').split('\n').filter(Boolean);
  const read = (tag, file) => remote('show', `docs-fixes/${tag}:${file}`);
  const commits = (tag) => Number(remote('rev-list', '--count', `docs-fixes/${tag}`));
  const fix = (number, version) => publishFix(root, { pullRequest: String(number), version });

  write(page, text('Frist', 'Lsat'));
  write('.github/workflows/ci.yml', 'on: push\n');
  release('1.16.0');
  write(english, text('Fisrt'));
  release('1.17.0');
  return { root, git, write, release, pullRequest, branches, read, commits, fix };
}

test('a fix reaches the latest version and, on request, an older one', (t) => {
  const { root, git, pullRequest, branches, read, fix } = repository(t);
  pullRequest(5, { [page]: text('First', 'Lsat'), [english]: text('First') });
  assert.deepEqual(fix(5), { tag: 'v1.17.0', branch: 'docs-fixes/v1.17.0', skipped: [], changed: true });
  assert.equal(read('v1.17.0', page), text('First', 'Lsat'));
  assert.equal(read('v1.17.0', english), text('First'));
  assert.deepEqual(branches(), ['docs-fixes/v1.17.0']);
  // 1.16 has no English: that part is skipped.
  assert.deepEqual(fix(5, '1.16').skipped, [english]);
  assert.equal(read('v1.16.0', page), text('First', 'Lsat'));
  // The branch has nothing but pages, and the checkout and the tags are intact.
  assert.equal(git('ls-tree', '-r', '--name-only', 'origin/docs-fixes/v1.17.0'), `${english}\n${page}\n`);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('show', `v1.17.0:${page}`), text('Frist', 'Lsat'));
  assert.equal(git('tag', '--list'), 'v1.16.0\nv1.17.0\n');
  assert.equal(readFileSync(join(root, page), 'utf8'), text('First', 'Lsat'));
});

test('fixes add up and repeating one changes nothing', (t) => {
  const { pullRequest, read, commits, fix } = repository(t);
  pullRequest(5, { [page]: text('First', 'Lsat') });
  pullRequest(6, { [page]: text('The first', 'Last') });
  fix(5);
  fix(6);
  assert.equal(read('v1.17.0', page), text('The first', 'Last'));
  assert.equal(commits('v1.17.0'), 3);
  // Although #6 changed the same line again.
  assert.match(fix(5).reason, /already includes #5/);
  assert.equal(fix(6).changed, false);
  assert.equal(read('v1.17.0', page), text('The first', 'Last'));
  assert.equal(commits('v1.17.0'), 3);
});

test('squashed pull requests are found too', (t) => {
  const { git, write, read, fix } = repository(t);
  write(page, text('First', 'Lsat'));
  git('commit', '-q', '-a', '-m', 'docs: Fix the guide (#7)');
  git('push', '-q', 'origin', 'main');
  assert.equal(fix(7).changed, true);
  assert.equal(read('v1.17.0', page), text('First', 'Lsat'));
});

test('anything other than a clean change to existing pages is rejected without pushing', (t) => {
  const { pullRequest, branches, fix } = repository(t);
  pullRequest(5, { [page]: text('First', 'Lsat'), 'packages/cli/src/cli.js': '// code\n' });
  assert.throws(() => fix(5), /#5 also changes files that are not documentation pages: packages\/cli\/src\/cli\.js/);
  pullRequest(6, { 'docs/x.schema.json': '{}\n' });
  assert.throws(() => fix(6), /not documentation pages: docs\/x\.schema\.json/);
  pullRequest(7, { 'docs/new.md': '# New\n' });
  assert.throws(() => fix(7), /adds or removes pages.*docs\/new\.md/);
  pullRequest(11, { [english]: text('First') });
  assert.throws(() => fix(11, '1.16'), /v1\.16\.0 does not have any of the pages/);
  pullRequest(8, { [english]: null });
  assert.throws(() => fix(8), /adds or removes pages/);
  pullRequest(9, { [page]: text('Not merged') }, { merge: false });
  assert.throws(() => fix(9), /#9 is not merged into main/);
  // #5 is not in the published version, so the line #10 changes is different there.
  pullRequest(10, { [page]: text('The first', 'Lsat') });
  assert.throws(() => fix(10), /#10 does not apply cleanly to v1\.17\.0.*docs\/guide\.md/);
  assert.throws(() => fix(10, '1.15'), /no version 1\.15\. Available: 1\.17, 1\.16/);
  assert.deepEqual(branches(), []);
});

test('the inputs are validated before running anything', (t) => {
  const { root } = repository(t);
  for (const pullRequest of [undefined, '', '0', '-1', '5 ', '#5', '$(id)', '--all', '5\n6']) {
    assert.throws(() => publishFix(root, { pullRequest }), /must be a number/, String(pullRequest));
  }
  for (const version of ['1', 'v1.16', '1.16.0', '1.16;id', '--all', '1.16\n']) {
    assert.throws(() => publishFix(root, { pullRequest: '5', version }), /must be a minor version/, version);
  }
  const { status, stderr } = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8', env: { ...process.env, PULL_REQUEST: '5', VERSION: '', GITHUB_ACTIONS: 'true' } });
  assert.equal(status, 1);
  assert.match(stderr, /^::error::#5 is not merged into main/);
});

test('the next patch starts from its own tag, which already has the fix', (t) => {
  const { git, release, pullRequest, branches, fix } = repository(t);
  pullRequest(5, { [page]: text('First', 'Lsat') });
  fix(5);
  release('1.17.1');
  assert.equal(git('show', `v1.17.1:${page}`), text('First', 'Lsat'));
  assert.match(fix(5).reason, /v1\.17\.1 already includes #5/);
  assert.deepEqual(branches(), ['docs-fixes/v1.17.0']);
});

test('a fix never prepares a release', (t) => {
  const { root, git, pullRequest, fix } = repository(t);
  pullRequest(5, { [page]: text('First', 'Lsat') });
  fix(5);
  git('fetch', '-q', 'origin');
  assert.deepEqual(prepare(root, { level: 'patch', date: '2026-02-03' }), { changed: false, reason: 'Nothing to publish since v1.17.0' });
});

test('only pages and the last patch of each version with a website count', () => {
  assert.ok(['docs/x.md', 'docs/en/x.md', 'CONTRIBUTING.md', 'website/src/content/docs/en/a/b.md'].every(isPage));
  assert.ok(!['README.md', 'docs/x.json', 'package.json', 'website/src/data/docs-nav.json', 'website/scripts/x.md', 'x/docs/x.md'].some(isPage));
  assert.deepEqual(
    publishedVersions(['v1.8.1', 'v1.9.0', 'v1.10.0', 'v1.10.2', 'v1.10.1', 'v2.0.0', 'v1.17.0-beta.1', 'docs-fixes/v1.17.4', '']).map(({ tag }) => tag),
    ['v2.0.0', 'v1.10.2', 'v1.9.0'],
  );
});
