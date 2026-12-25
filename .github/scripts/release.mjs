// Prepares the next release and reads release notes.
//
// Usage:
//   node .github/scripts/release.mjs prepare [auto|patch|minor|major]
//     Writes the next version, the changed template versions and the changelog
//     section to the working tree. Does nothing when there is nothing to publish
//     or when the current version has no tag yet (its release is in progress).
//   node .github/scripts/release.mjs notes
//     Prints the changelog section of the version in package.json.
//
// `prepare` writes its result to $GITHUB_OUTPUT and the pull request body to
// $RELEASE_PR_BODY when they are set.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const compareUrl = 'https://github.com/LAKBAST/create-my-saas/compare/';
// Only these change what people get from the package.
const published = /^(templates\/|extensions\/|packages\/cli\/(bin|src)\/)/;
const notPublished = /\.md$|(^|\/)tests?\//;
const sectionByType = { feat: 'Added', fix: 'Fixed', perf: 'Changed', refactor: 'Changed', security: 'Security' };
const silentTypes = new Set(['build', 'chore', 'ci', 'docs', 'style', 'test']);
const names = {
  fastapi: 'FastAPI', fastify: 'Fastify', nestjs: 'NestJS', astro: 'Astro', nextjs: 'Next.js', 'react-router': 'React Router',
};

export const isPublished = (file) => published.test(file) && !notPublished.test(file);

export function bump(version, level) {
  const [major, minor, patch] = version.split('.').map(Number);
  if (level === 'major') return `${major + 1}.0.0`;
  if (level === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/** Turns a merged change into a changelog entry, or null when it is internal. */
export function entryFor(subject, body) {
  const merge = /^Merge pull request #(\d+) /.exec(subject);
  const squash = / \(#(\d+)\)$/.exec(subject);
  const number = merge?.[1] ?? squash?.[1];
  let title = merge ? body.trim().split('\n')[0] : subject.replace(/ \(#\d+\)$/, '');
  if (!title) title = subject;
  let section = 'Changed';
  const nexo = /^(?:nexo-task\/\w+:\s*)?Nexo-\d+\s*·\s*(.+)$/.exec(title);
  const conventional = /^([a-z]+)(?:\(([^)]+)\))?!?:\s*(.+)$/.exec(title);
  if (nexo) {
    section = 'Fixed';
    title = nexo[1];
  } else if (conventional) {
    const [, type, scope, text] = conventional;
    if (silentTypes.has(type)) return null;
    section = sectionByType[type] ?? 'Changed';
    title = names[scope] ? `${names[scope]}: ${text}` : text;
  }
  return { section, text: `- ${title.trim().replace(/\.$/, '')}${number ? ` (#${number})` : ''}.` };
}

const heading = '## [Unreleased]';

function unreleasedRange(changelog) {
  const start = changelog.indexOf(`${heading}\n`);
  if (start < 0) throw new Error(`CHANGELOG.md has no "${heading}" section`);
  const from = start + heading.length + 1;
  const next = changelog.indexOf('\n## [', from - 1);
  const links = changelog.indexOf('\n[Unreleased]:', from - 1);
  const to = next >= 0 ? next + 1 : links >= 0 ? links + 1 : changelog.length;
  return { from, to };
}

export function unreleased(changelog) {
  const { from, to } = unreleasedRange(changelog);
  return changelog.slice(from, to).trim();
}

/** Adds entries to the matching subsections, keeping what is already written. */
export function addEntries(body, entries) {
  const blocks = body.split(/^(?=### )/m).map((block) => block.trim()).filter(Boolean);
  for (const { section, text } of entries) {
    const index = blocks.findIndex((block) => block.split('\n')[0] === `### ${section}`);
    if (index < 0) blocks.push(`### ${section}\n\n${text}`);
    else blocks[index] += `\n${text}`;
  }
  return blocks.join('\n\n');
}

export function releaseChangelog(changelog, { previous, version, date, body }) {
  const { from, to } = unreleasedRange(changelog);
  const released = `${changelog.slice(0, from)}\n## [${version}] - ${date}\n\n${body}\n\n${changelog.slice(to)}`;
  const link = `[Unreleased]: ${compareUrl}v${previous}...HEAD`;
  if (!released.includes(link)) throw new Error(`CHANGELOG.md has no "${link}" link`);
  return released.replace(link, () => `[Unreleased]: ${compareUrl}v${version}...HEAD\n[${version}]: ${compareUrl}v${previous}...v${version}`);
}

export function releaseNotes(changelog, version) {
  const start = changelog.indexOf(`## [${version}]`);
  if (start < 0) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const from = changelog.indexOf('\n', start) + 1;
  const ends = ['\n## [', '\n[Unreleased]:'].map((mark) => changelog.indexOf(mark, from - 1)).filter((index) => index >= 0);
  const notes = changelog.slice(from, ends.length ? Math.min(...ends) : undefined).trim();
  if (!notes) throw new Error(`The CHANGELOG.md section for ${version} is empty`);
  return notes;
}

const readText = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const versionOf = (text) => JSON.parse(text).version;

function setVersion(path, from, to) {
  const text = readText(path);
  const updated = text.replace(`"version": "${from}"`, `"version": "${to}"`);
  if (versionOf(updated) !== to) throw new Error(`Could not update the version in ${path}`);
  writeFileSync(path, updated);
}

/** Manifests whose files changed since the tag without a new version. */
function staleManifests(root, git, tag, files) {
  const candidates = [];
  for (const kind of ['backend', 'frontend']) {
    for (const directory of readdirSync(join(root, 'templates', kind))) {
      const id = directory.replace(/-starter$/, '');
      candidates.push({ directory: `templates/${kind}/${directory}`, file: 'template.manifest.json', label: names[id] ?? id, frontend: kind === 'frontend' });
    }
  }
  if (existsSync(join(root, 'extensions'))) {
    for (const directory of readdirSync(join(root, 'extensions'))) {
      candidates.push({ directory: `extensions/${directory}`, file: 'extension.manifest.json', extension: true });
    }
  }
  return candidates.flatMap((candidate) => {
    const path = `${candidate.directory}/${candidate.file}`;
    if (!existsSync(join(root, path))) return [];
    const changed = files.some((file) => file.startsWith(`${candidate.directory}/`)
      || (candidate.frontend && file === 'templates/shared/api-contract.ts'));
    if (!changed) return [];
    let before;
    try {
      before = versionOf(git('show', `${tag}:${path}`));
    } catch {
      return []; // New since the tag: it already has its first version.
    }
    const manifest = JSON.parse(readText(join(root, path)));
    const version = manifest.version === before ? bump(before, 'patch') : manifest.version;
    const label = candidate.extension ? `extensión ${manifest.displayName}` : candidate.label;
    return [{ path, current: manifest.version, version, label }];
  });
}

export function prepare(root, { level = 'auto', date }) {
  if (!['auto', 'patch', 'minor', 'major'].includes(level)) throw new Error(`Unknown release level: ${level}`);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  const previous = versionOf(readText(join(root, 'package.json')));
  const tag = `v${previous}`;
  if (!git('tag', '--list', tag).trim()) return { changed: false, reason: `${tag} has no tag yet: its release is in progress` };

  const files = git('diff', '--name-only', '--no-renames', tag, 'HEAD').split('\n').filter(isPublished);
  if (!files.length) return { changed: false, reason: `Nothing to publish since ${tag}` };

  const generated = [];
  const commits = git('log', '--first-parent', '--reverse', '-z', '--format=%H%x1f%s%x1f%b', `${tag}..HEAD`).split('\0').filter(Boolean);
  for (const commit of commits) {
    const [hash, subject, body] = commit.trim().split('\x1f');
    const touched = git('diff', '--name-only', '--no-renames', `${hash}^1`, hash).split('\n');
    // Whoever edits the changelog has already described the change.
    if (touched.includes('CHANGELOG.md') || !touched.some(isPublished)) continue;
    const entry = entryFor(subject, body ?? '');
    if (entry) generated.push(entry);
  }

  const changelog = readText(join(root, 'CHANGELOG.md'));
  const written = unreleased(changelog);
  if (!written && !generated.length) return { changed: false, reason: `Only internal changes since ${tag}` };

  let body = addEntries(written, generated);
  const effective = level === 'auto' ? (/^### Added$/m.test(body) ? 'minor' : 'patch') : level;
  const version = bump(previous, effective);

  const manifests = staleManifests(root, git, tag, files);
  if (manifests.length) {
    body = addEntries(body, [{ section: 'Changed', text: `- Plantillas y extensiones: ${manifests.map((item) => `${item.label} ${item.version}`).join(', ')}.` }]);
  }
  for (const manifest of manifests) {
    if (manifest.version !== manifest.current) setVersion(join(root, manifest.path), manifest.current, manifest.version);
  }
  setVersion(join(root, 'package.json'), previous, version);
  setVersion(join(root, 'packages/cli/package.json'), previous, version);
  writeFileSync(join(root, 'CHANGELOG.md'), releaseChangelog(changelog, { previous, version, date, body }));
  return { changed: true, version, previous, body, generated };
}

export function pullRequestBody({ version, previous, body, generated }) {
  const review = generated.length
    ? `**Revisa estas entradas.** Salen del título de cada PR, porque no tenían texto en \`[Unreleased]\`:\n\n${generated.map(({ text }) => text).join('\n')}\n\nPara mejorarlas, edita \`CHANGELOG.md\` en esta rama. Desde ese momento la automatización deja de actualizar la rama.`
    : 'Todas las entradas estaban escritas en `[Unreleased]`.';
  return `**Fusionar esta PR publica \`${version}\` en npm.** Una versión publicada no se puede reemplazar.\n\nAl fusionarla, **Publish CLI** pasa las comprobaciones, publica el paquete y crea la etiqueta \`v${version}\` y la GitHub Release. Si no quieres publicar todavía, déjala abierta: se actualiza con cada cambio en \`main\`.\n\n${review}\n\n## Changelog\n\n[Cambios desde v${previous}](${compareUrl}v${previous}...main)\n\n${body}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, level] = process.argv.slice(2);
  if (command === 'notes') {
    console.log(releaseNotes(readText('CHANGELOG.md'), versionOf(readText('package.json'))));
  } else if (command === 'prepare') {
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());
    const result = prepare(process.cwd(), { level, date });
    console.log(result.changed ? `Prepared ${result.version}` : result.reason);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `changed=${result.changed}\nversion=${result.version ?? ''}\n`);
    if (result.changed && process.env.RELEASE_PR_BODY) writeFileSync(process.env.RELEASE_PR_BODY, pullRequestBody(result));
  } else {
    console.error('Usage: release.mjs prepare [auto|patch|minor|major] | notes');
    process.exitCode = 1;
  }
}
