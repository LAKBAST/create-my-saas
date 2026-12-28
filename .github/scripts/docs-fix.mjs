// Copies a documentation fix that is already on main to a published version, so
// that the website shows it without waiting for the next release.
//
// Usage: PULL_REQUESTS="123 124" [VERSION=1.16] node .github/scripts/docs-fix.mjs
//        BRANCH=docs-fixes/v1.17.5 node .github/scripts/docs-fix.mjs push
//
// The first command only moves refs/remotes/origin/docs-fixes/vX.Y.Z in this clone,
// so that the website can be built with the fix. The second one publishes it: a fix
// that breaks the website would also break every build after it.
//
// Each tag has its own branch, docs-fixes/vX.Y.Z, that website/scripts/sync-docs.mjs
// reads instead of the tag. It stops being used when the next patch is tagged,
// which already includes the fix. The branch only contains Markdown pages and has
// no history in common with main: GitHub does not let the workflow token push
// workflow files that are not on another branch, as those of an old tag.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// First version with a website.
const firstMinor = [1, 9];
const trailer = 'Docs-Fix';

/** The only files a fix can change. The index and the schemas come from the tag. */
export const isPage = (file) => file === 'CONTRIBUTING.md' || /^(docs|website\/src\/content\/docs)\/.+\.md$/.test(file);

export const fixesBranch = (tag) => `docs-fixes/${tag}`;
const trackingRef = (branch) => `refs/remotes/origin/${branch}`;

/** Last patch of each minor version with a website, newest first. */
export function publishedVersions(tags) {
  const versions = tags
    .map((tag) => /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag))
    .filter(Boolean)
    .map(([tag, ...numbers]) => ({ tag, minor: numbers.slice(0, 2).join('.'), numbers: numbers.map(Number) }))
    .filter(({ numbers: [major, minor] }) => major > firstMinor[0] || (major === firstMinor[0] && minor >= firstMinor[1]))
    .sort((a, b) => b.numbers[0] - a.numbers[0] || b.numbers[1] - a.numbers[1] || b.numbers[2] - a.numbers[2]);
  return versions.filter(({ minor }, index) => versions.findIndex((other) => other.minor === minor) === index).map(({ tag, minor }) => ({ tag, minor }));
}

/** Applies the pull request to the fixes branch of this clone, without pushing it. */
export function prepareFix(root, { pullRequest, version = '' }) {
  if (!/^[1-9]\d{0,8}$/.test(pullRequest ?? '')) throw new Error('The pull request must be a number, for example 123');
  if (version && !/^\d+\.\d+$/.test(version)) throw new Error('The version must be a minor version, for example 1.16');

  const scratch = mkdtempSync(join(tmpdir(), 'create-my-saas-docs-fix-'));
  const name = 'github-actions[bot]';
  const email = '41898282+github-actions[bot]@users.noreply.github.com';
  const env = {
    ...process.env, GIT_INDEX_FILE: join(scratch, 'index'),
    GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email,
  };
  const raw = (args, input) => execFileSync('git', args, { cwd: root, env, input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  const git = (...args) => raw(args).toString().trim();
  const succeeds = (...args) => spawnSync('git', args, { cwd: root, env, stdio: 'ignore' }).status === 0;
  const pagesOf = (ref) => git('ls-tree', '-r', '-z', '--name-only', ref).split('\0').filter(isPage);

  try {
    const tags = git('tag', '--list', 'v*').split('\n');
    // The tag that is about to appear would replace the one that gets the fix.
    const { version: current } = JSON.parse(git('show', 'origin/main:package.json'));
    if (!tags.includes(`v${current}`) && (!version || current.startsWith(`${version}.`))) throw new Error(`Se está publicando la ${current}; repítelo cuando termine`);
    const versions = publishedVersions(tags);
    const target = version ? versions.find(({ minor }) => minor === version) : versions[0];
    if (!target) throw new Error(version ? `The website has no version ${version}. Available: ${versions.map(({ minor }) => minor).join(', ')}` : 'There are no published versions');
    const { tag } = target;

    // Only merge commits: anyone can mention (#123) in the title of any other commit.
    const history = git('log', '--first-parent', '--merges', '--format=%H%x1f%s', 'origin/main').split('\n').map((line) => line.split('\x1f'));
    const merged = history.find(([, subject]) => subject?.startsWith(`Merge pull request #${pullRequest} `));
    if (!merged) throw new Error(`#${pullRequest} is not merged into main`);
    const [commit] = merged;

    const changes = git('diff', '--name-status', '--no-renames', '-z', `${commit}^1`, commit).split('\0');
    const files = [];
    for (let index = 0; index + 1 < changes.length; index += 2) files.push({ status: changes[index], file: changes[index + 1] });
    const other = files.filter(({ file }) => !isPage(file)).map(({ file }) => file);
    if (other.length) throw new Error(`#${pullRequest} also changes files that are not documentation pages: ${other.join(', ')}`);
    const structural = files.filter(({ status }) => status !== 'M').map(({ file }) => file);
    if (structural.length) throw new Error(`#${pullRequest} adds or removes pages, which only a new version can do: ${structural.join(', ')}`);
    if (!files.length) throw new Error(`#${pullRequest} does not change anything`);

    const branch = fixesBranch(tag);
    const remote = trackingRef(branch);
    const result = { tag, branch, skipped: [] };
    if (succeeds('merge-base', '--is-ancestor', commit, `refs/tags/${tag}`)) return { ...result, changed: false, reason: `${tag} already includes #${pullRequest}` };
    let tip = succeeds('rev-parse', '--verify', '--quiet', remote) ? git('rev-parse', remote) : undefined;
    // Looking at the text is not enough: a later fix may have changed it again.
    if (tip && git('log', `--format=%(trailers:key=${trailer},valueonly)`, tip).split('\n').includes(commit)) {
      return { ...result, changed: false, reason: `${branch} already includes #${pullRequest}` };
    }

    if (tip) {
      git('read-tree', tip);
    } else {
      git('read-tree', '--empty');
      const pages = new Set(pagesOf(`refs/tags/${tag}`));
      const entries = git('ls-tree', '-r', '-z', `refs/tags/${tag}`).split('\0').filter((entry) => pages.has(entry.slice(entry.indexOf('\t') + 1)));
      raw(['update-index', '-z', '--index-info'], `${entries.join('\0')}\0`);
      tip = git('commit-tree', git('write-tree'), '-m', `docs: Páginas de ${tag}`);
    }

    const existing = new Set(pagesOf(tip));
    const conflicts = [];
    let applied = 0;
    for (const { file } of files) {
      // For example, the English translation in a version that did not have one.
      if (!existing.has(file)) { result.skipped.push(file); continue; }
      const sides = [tip, `${commit}^1`, commit].map((ref, index) => {
        const path = join(scratch, String(index));
        writeFileSync(path, raw(['cat-file', 'blob', `${ref}:${file}`]));
        return path;
      });
      const merge = spawnSync('git', ['merge-file', '-p', ...sides], { cwd: root, env, maxBuffer: 64 * 1024 * 1024 });
      if (merge.status !== 0) { conflicts.push(file); continue; }
      const blob = raw(['hash-object', '-w', '--stdin'], merge.stdout).toString().trim();
      git('update-index', '--add', '--cacheinfo', `100644,${blob},${file}`);
      applied += 1;
    }
    if (conflicts.length) throw new Error(`#${pullRequest} does not apply cleanly to ${tag}, because the text is different there: ${conflicts.join(', ')}`);
    if (!applied) throw new Error(`${tag} does not have any of the pages that #${pullRequest} changes: ${result.skipped.join(', ')}`);

    const tree = git('write-tree');
    if (tree === git('rev-parse', `${tip}^{tree}`)) return { ...result, changed: false, reason: `${tag} already has the text of #${pullRequest}` };
    const fix = git('commit-tree', tree, '-p', tip, '-m', `docs: Corregir la documentación de ${tag} (#${pullRequest})`, '-m', `${trailer}: ${commit}`);
    git('update-ref', remote, fix);
    return { ...result, changed: true };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Publishes the prepared branch. Never forced: it fails if someone else has pushed to it. */
export function pushFix(root, branch) {
  if (!/^docs-fixes\/v\d+\.\d+\.\d+$/.test(branch ?? '')) throw new Error('The branch must be like docs-fixes/v1.17.5');
  execFileSync('git', ['push', '--quiet', 'origin', `${trackingRef(branch)}:refs/heads/${branch}`], { cwd: root, stdio: 'pipe' });
}

/** Several pull requests go in the given order, each one on top of the previous one. */
function prepareAll(root, { PULL_REQUESTS = '', VERSION, GITHUB_OUTPUT }) {
  const results = PULL_REQUESTS.trim().split(/\s+/).map((pullRequest) => {
    const result = prepareFix(root, { pullRequest, version: VERSION });
    console.log(result.changed ? `Prepared ${result.branch} with #${pullRequest}` : `${result.reason}: nothing to change`);
    if (result.skipped.length) console.log(`Not in this version: ${result.skipped.join(', ')}`);
    return result;
  });
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `branch=${results[0].branch}\nchanged=${results.some(({ changed }) => changed)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === 'push') pushFix(process.cwd(), process.env.BRANCH);
    else prepareAll(process.cwd(), process.env);
  } catch (error) {
    console.error(`${process.env.GITHUB_ACTIONS === 'true' ? '::error::' : ''}${error.message}`);
    process.exitCode = 1;
  }
}
