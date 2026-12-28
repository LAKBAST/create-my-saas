// Prepara la documentación de cada versión publicada de create-my-saas.
//
// - La raíz de la web es la última versión: el último tag vX.Y.Z.
// - Cada versión menor anterior va bajo /vX.Y/, con su último parche, desde la 1.9.
//   Las anteriores no tienen web ni introducción, solo unas páginas de referencia.
// - Si un tag tiene su rama docs-fixes/vX.Y.Z, sus páginas salen de ella
//   (.github/scripts/docs-fix.mjs).
// - Lo que hay en el árbol de trabajo va bajo /next/, solo si difiere de la última.
//
// Las fuentes son docs/*.md, docs/en/*.md y CONTRIBUTING.md, más las páginas de
// website/src/content/docs. El índice de cada versión es su docs-nav.json o, en las
// que salieron antes de que existiera, docs-nav-legacy.json, que no debe cambiar.
// Todo lo generado está en .gitignore: edita siempre los originales. En `npm run dev`
// se vuelve a ejecutar al guardarlos (astro.config.mjs) y solo escribe lo que cambia.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixesBranch, isPage, publishedVersions } from '../../.github/scripts/docs-fix.mjs';

const website = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repoRoot = path.join(website, '..');
const pagesDir = path.join(website, '.generated', 'docs');
const publicDir = path.join(website, 'public');
const repo = 'https://github.com/LAKBAST/create-my-saas';
const navFile = 'website/src/data/docs-nav.json';
const legacyNav = readFileSync(path.join(website, 'scripts', 'docs-nav-legacy.json'), 'utf8');
const sourcePaths = ['docs', 'CONTRIBUTING.md', 'package.json', 'website/src/content/docs', navFile];
const langs = ['es', 'en'];

const working = readWorkingTree();
checkWorkingTree(working);
const releases = readReleases();
if (!releases.length) {
	const message = 'No hay etiquetas vX.Y.Z desde la 1.9. Descárgalas con "git fetch --tags".';
	// Publicar sin ellas borraría las versiones antiguas de la web.
	if (process.env.GITHUB_ACTIONS === 'true') throw new Error(message);
	console.warn(`${message} Se genera solo la documentación de este árbol.`);
}

const versions = releases.map(({ tag, minor, files, fixed }, index) => ({
	id: minor,
	ref: tag,
	prefix: index === 0 ? '' : `v${minor}/`,
	latest: index === 0,
	files,
	fixed,
}));
if (!versions.length) {
	const { version } = JSON.parse(working.get('package.json'));
	versions.push({ id: version.split('.').slice(0, 2).join('.'), ref: 'main', prefix: '', latest: true, files: working });
} else if (differs(working, versions[0].files)) {
	versions.push({ id: 'next', ref: 'main', prefix: 'next/', latest: false, files: working });
}

const written = new Set();
for (const version of versions) {
	version.nav = navOf(version.files);
	version.package = JSON.parse(version.files.get('package.json')).name;
	// También protege de publicar una versión posterior a la 1.9 sin su página de entrada.
	if (!version.nav.some(({ items }) => items.some((item) => item.key === 'home' && item.es))) {
		throw new Error(`La versión ${version.id} (${version.ref}) no tiene introducción en español: falta la página "home" de su índice. Publica otra versión de corrección con ella.`);
	}
	await writeVersion(version);
}
await write(
	path.join(website, 'src', 'data', 'versions.json'),
	`${JSON.stringify(versions.map(({ id, prefix, latest, package: name, nav }) => ({ id, prefix, latest, package: name, nav })), null, '\t')}\n`,
);
// Quita lo generado antes que ya no corresponde a ninguna versión.
const generated = [pagesDir, ...readdirSync(publicDir).filter((entry) => /^(schemas|next|v\d+\.\d+)$/.test(entry)).map((entry) => path.join(publicDir, entry))];
for (const directory of generated) {
	for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
		const file = path.join(entry.parentPath, entry.name);
		if (entry.isFile() && !written.has(file)) await rm(file);
	}
}
console.log(`Documentación: ${versions.map(({ id, ref, fixed }) => `${id} (${ref}${fixed ? ' corregida' : ''})`).join(', ')}`);

/** Escribe solo si cambia, para que en desarrollo se recargue solo lo editado. */
async function write(file, content) {
	written.add(file);
	if (existsSync(file) && (await readFile(file, 'utf8')) === content) return;
	await mkdir(path.dirname(file), { recursive: true });
	await writeFile(file, content);
}

/** Archivo del repositorio del que sale una página. */
function sourceOf(lang, page, files) {
	const slug = page.match(/^(?:referencia|reference)\/(.+)$/)?.[1];
	if (!slug) return `website/src/content/docs/${lang === 'en' ? 'en/' : ''}${page}.md`;
	if (lang === 'en') return `docs/en/${slug}.md`;
	return slug === 'contributing' && !files.has('docs/contributing.md') ? 'CONTRIBUTING.md' : `docs/${slug}.md`;
}

/** Índice de una versión, solo con las páginas y los idiomas que tiene. */
function navOf(files) {
	return JSON.parse(files.get(navFile) ?? legacyNav)
		.map(({ label, items }) => ({
			label,
			items: items
				.map((item) => {
					const found = langs.filter((lang) => item[lang] && files.has(sourceOf(lang, item[lang], files)));
					return { ...(item.key && { key: item.key }), ...Object.fromEntries(found.map((lang) => [lang, item[lang]])) };
				})
				.filter((item) => langs.some((lang) => item[lang])),
		}))
		.filter(({ items }) => items.length);
}

async function writeVersion(version) {
	const { id, ref, prefix, files, nav, fixed } = version;
	const schemas = [...files.keys()].filter((file) => /^docs\/[^/]+\.json$/.test(file));
	for (const file of schemas) await write(path.join(publicDir, prefix, 'schemas', path.basename(file)), files.get(file));

	for (const lang of langs) {
		const pages = nav.flatMap(({ items }) => items).flatMap((item) => (item[lang] ? [item[lang]] : []));
		const published = new Map(pages.map((page) => [sourceOf(lang, page, files), page]));
		for (const [source, page] of published) {
			const editUrl = (version.latest || id === 'next') && working.has(source) ? `editUrl: ${repo}/edit/main/${source}\n` : '';
			const content = files.get(source);
			// Para saber dónde corregirla.
			const origin = `${fixed?.has(source) ? fixesBranch(ref) : ref}:${source}`;
			let output;
			if (source.startsWith('website/')) {
				// Ya tiene frontmatter y sus enlaces son relativos a la web.
				if (!content.startsWith('---\n')) throw new Error(`${origin} debe empezar por su frontmatter`);
				output = `---\n${editUrl}${content.slice(4)}`;
			} else {
				const match = content.match(/^#\s+(.+)\n/);
				if (!match) throw new Error(`${origin} debe empezar por un título "# ..."`);
				// Desde la página se sube hasta la raíz de la web: idioma, versión y ruta.
				const toRoot = '../'.repeat((lang === 'en' ? 1 : 0) + (prefix ? 1 : 0) + page.split('/').length);
				const link = (target) => {
					if (/^(https?:|mailto:|#)/.test(target)) return target;
					const [file, hash] = target.split('#');
					const anchor = hash ? `#${hash}` : '';
					const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(source), file));
					if (published.has(resolved)) return `${toRoot}${lang === 'en' ? 'en/' : ''}${prefix}${published.get(resolved)}/${anchor}`;
					if (schemas.includes(resolved)) return `${toRoot}${prefix}schemas/${path.posix.basename(resolved)}`;
					return `${repo}/blob/${ref}/${resolved}${anchor}`;
				};
				const body = content.slice(match[0].length).replace(/\]\(([^)\s]+)\)/g, (_, target) => `](${link(target)})`);
				output = `---\ntitle: ${JSON.stringify(match[1].trim())}\n${editUrl}---\n${body}`;
			}
			await write(path.join(pagesDir, id, lang, `${page}.md`), output);
		}
	}
}

/**
 * Comprueba el árbol de trabajo antes de que se publique, porque una etiqueta ya no se
 * puede corregir: cada página necesita su traducción y al revés, y el índice debe
 * conservar las claves de las páginas que enlaza el resto de la web.
 */
function checkWorkingTree(files) {
	const keysOf = (nav) => JSON.parse(nav).flatMap(({ items }) => items).flatMap(({ key }) => key ?? []);
	const keys = keysOf(files.get(navFile));
	const wrong = keysOf(legacyNav).filter((key) => keys.filter((other) => other === key).length !== 1);
	if (wrong.length) throw new Error(`${navFile} debe marcar una sola página con cada una de estas claves: ${wrong.join(', ')}`);

	const slugs = (folder) => new Set([...files.keys()].filter((file) => path.posix.dirname(file) === folder && file.endsWith('.md')).map((file) => path.posix.basename(file, '.md')));
	const es = slugs('docs').add('contributing');
	const en = slugs('docs/en');
	const missing = [
		...[...es].filter((slug) => !en.has(slug)).map((slug) => `docs/en/${slug}.md`),
		...[...en].filter((slug) => !es.has(slug)).map((slug) => `docs/${slug}.md`),
	];
	for (const { items } of JSON.parse(files.get(navFile))) {
		for (const item of items) {
			for (const lang of langs) {
				const source = sourceOf(lang, item[lang], files);
				if (!files.has(source) && !missing.includes(source)) missing.push(source);
			}
		}
	}
	if (missing.length) throw new Error(`Faltan páginas o traducciones de la documentación: ${missing.join(', ')}`);
}

/** ¿Cambia alguna página, esquema o el índice respecto a la última versión? */
function differs(current, released) {
	const content = (files) => {
		const nav = navOf(files);
		const sources = nav.flatMap(({ items }) => items).flatMap((item) => langs.filter((lang) => item[lang]).map((lang) => sourceOf(lang, item[lang], files)));
		const schemas = [...files.keys()].filter((file) => /^docs\/[^/]+\.json$/.test(file)).sort();
		return JSON.stringify([nav, [...sources, ...schemas].map((file) => [file, files.get(file)])]);
	};
	return content(current) !== content(released);
}

function readWorkingTree() {
	const files = new Map();
	const add = (file) => files.set(file, normalize(readFileSync(path.join(repoRoot, file), 'utf8')));
	for (const source of sourcePaths) {
		const absolute = path.join(repoRoot, source);
		if (!existsSync(absolute)) continue;
		if (path.extname(source)) { add(source); continue; }
		for (const entry of readdirSync(absolute, { recursive: true, withFileTypes: true })) {
			if (entry.isFile()) add(path.relative(repoRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
		}
	}
	return files;
}

/**
 * Último parche de cada versión menor desde la 1.9, de la más nueva a la más antigua.
 * Las páginas corregidas después de publicarlo salen de su rama docs-fixes/vX.Y.Z; el
 * índice, los esquemas y lo demás, siempre de la etiqueta.
 */
function readReleases() {
	const lines = (args) => git(args, { optional: true })?.toString().split('\n').filter(Boolean) ?? [];
	const branches = new Set(lines(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin/docs-fixes/']));
	return publishedVersions(lines(['tag', '--list', 'v*'])).map(({ tag, minor }) => {
		const names = git(['ls-tree', '-r', '-z', '--name-only', tag, '--', ...sourcePaths]).toString().split('\0').filter(Boolean);
		const files = readFiles(tag, names);
		const branch = `refs/remotes/origin/${fixesBranch(tag)}`;
		if (!branches.has(branch)) return { tag, minor, files };
		const fixed = new Map([...readFiles(branch, names.filter(isPage), { optional: true })].filter(([name, content]) => content !== files.get(name)));
		return { tag, minor, files: new Map([...files, ...fixed]), fixed };
	});
}

/** Contenido de varios archivos de una etiqueta o rama con un solo proceso de git. */
function readFiles(ref, names, { optional = false } = {}) {
	const output = git(['cat-file', '--batch'], { input: names.map((name) => `${ref}:${name}\n`).join('') });
	const files = new Map();
	let offset = 0;
	for (const name of names) {
		const end = output.indexOf('\n', offset);
		const header = output.subarray(offset, end).toString();
		offset = end + 1;
		if (optional && header.endsWith(' missing')) continue;
		const size = Number(header.split(' ')[2]);
		if (!Number.isInteger(size)) throw new Error(`No se puede leer ${ref}:${name}`);
		files.set(name, normalize(output.subarray(offset, offset + size).toString('utf8')));
		offset += size + 1;
	}
	return files;
}

// Git puede dejar CRLF en el árbol de trabajo; las etiquetas siempre tienen LF.
function normalize(text) {
	return text.replaceAll('\r\n', '\n');
}

function git(args, { input, optional = false } = {}) {
	const result = spawnSync('git', args, { cwd: repoRoot, input, maxBuffer: 256 * 1024 * 1024 });
	if (result.status === 0) return result.stdout;
	if (optional) return undefined;
	throw new Error(`git ${args[0]} ha fallado: ${result.stderr ?? result.error}`);
}
