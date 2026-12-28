// Prepara la documentación de cada versión publicada de create-my-saas.
//
// - La raíz de la web es la última versión: el último tag vX.Y.Z.
// - Cada versión menor anterior va bajo /vX.Y/, con su último parche.
// - Lo que hay en el árbol de trabajo va bajo /next/, solo si difiere de la última.
//
// Las fuentes son docs/*.md, docs/en/*.md y CONTRIBUTING.md, más las páginas de
// website/src/content/docs. El índice de cada versión es su docs-nav.json. Todo
// lo generado está en .gitignore: edita siempre los originales.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const website = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repoRoot = path.join(website, '..');
const pagesDir = path.join(website, '.generated', 'docs');
const publicDir = path.join(website, 'public');
const repo = 'https://github.com/LAKBAST/create-my-saas';
const navFile = 'website/src/data/docs-nav.json';
// Primera página de la documentación. Las versiones anteriores a la web (1.9) no la
// tienen: solo guardan unas pocas páginas de referencia sueltas y no se publican.
const introduction = 'website/src/content/docs/empezar/introduccion.md';
const sourcePaths = ['docs', 'CONTRIBUTING.md', 'website/src/content/docs', navFile];
const langs = ['es', 'en'];

const working = readWorkingTree();
checkTranslations(working);
const releases = readReleases();
if (!releases.length) {
	const message = 'No hay etiquetas vX.Y.Z con documentación. Descárgalas con "git fetch --tags".';
	// Publicar sin ellas borraría las versiones antiguas de la web.
	if (process.env.GITHUB_ACTIONS === 'true') throw new Error(message);
	console.warn(`${message} Se genera solo la documentación de este árbol.`);
}

// Las etiquetas anteriores a docs-nav.json usan el primer índice que se publicó,
// para que reorganizar el actual no cambie las versiones antiguas.
const firstNav = releases.findLast((release) => release.files.has(navFile))?.files.get(navFile) ?? working.get(navFile);

const versions = releases.map(({ tag, minor, files }, index) => ({
	id: minor,
	ref: tag,
	prefix: index === 0 ? '' : `v${minor}/`,
	latest: index === 0,
	files,
}));
if (!versions.length) {
	const { version } = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
	versions.push({ id: version.split('.').slice(0, 2).join('.'), ref: 'main', prefix: '', latest: true, files: working });
} else if (differs(working, versions[0].files)) {
	versions.push({ id: 'next', ref: 'main', prefix: 'next/', latest: false, files: working });
}

await rm(pagesDir, { recursive: true, force: true });
for (const entry of await readdir(publicDir)) {
	if (/^(schemas|next|v\d+\.\d+)$/.test(entry)) await rm(path.join(publicDir, entry), { recursive: true, force: true });
}

for (const version of versions) {
	version.nav = navOf(version.files);
	await writeVersion(version);
}
await writeFile(
	path.join(website, 'src', 'data', 'versions.json'),
	`${JSON.stringify(versions.map(({ id, prefix, latest, nav }) => ({ id, prefix, latest, nav })), null, '\t')}\n`,
);
console.log(`Documentación: ${versions.map(({ id, ref }) => `${id} (${ref})`).join(', ')}`);

/** Archivo del repositorio del que sale una página. */
function sourceOf(lang, page, files) {
	const slug = page.match(/^(?:referencia|reference)\/(.+)$/)?.[1];
	if (!slug) return `website/src/content/docs/${lang === 'en' ? 'en/' : ''}${page}.md`;
	if (lang === 'en') return `docs/en/${slug}.md`;
	return slug === 'contributing' && !files.has('docs/contributing.md') ? 'CONTRIBUTING.md' : `docs/${slug}.md`;
}

/** Índice de una versión, solo con las páginas y los idiomas que tiene. */
function navOf(files) {
	return JSON.parse(files.get(navFile) ?? firstNav)
		.map(({ label, items }) => ({
			label,
			items: items
				.map((item) => Object.fromEntries(langs.filter((lang) => item[lang] && files.has(sourceOf(lang, item[lang], files))).map((lang) => [lang, item[lang]])))
				.filter((item) => Object.keys(item).length),
		}))
		.filter(({ items }) => items.length);
}

async function writeVersion(version) {
	const { id, ref, prefix, files, nav } = version;
	const schemas = [...files.keys()].filter((file) => /^docs\/[^/]+\.json$/.test(file));
	const schemasDir = path.join(publicDir, prefix, 'schemas');
	await mkdir(schemasDir, { recursive: true });
	for (const file of schemas) await writeFile(path.join(schemasDir, path.basename(file)), files.get(file));

	for (const lang of langs) {
		const pages = nav.flatMap(({ items }) => items).flatMap((item) => (item[lang] ? [item[lang]] : []));
		const published = new Map(pages.map((page) => [sourceOf(lang, page, files), page]));
		for (const [source, page] of published) {
			const editUrl = (version.latest || id === 'next') && working.has(source) ? `editUrl: ${repo}/edit/main/${source}\n` : '';
			const content = files.get(source);
			let output;
			if (source.startsWith('website/')) {
				// Ya tiene frontmatter y sus enlaces son relativos a la web.
				if (!content.startsWith('---\n')) throw new Error(`${ref}:${source} debe empezar por su frontmatter`);
				output = `---\n${editUrl}${content.slice(4)}`;
			} else {
				const match = content.match(/^#\s+(.+)\n/);
				if (!match) throw new Error(`${ref}:${source} debe empezar por un título "# ..."`);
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
			const target = path.join(pagesDir, id, lang, `${page}.md`);
			await mkdir(path.dirname(target), { recursive: true });
			await writeFile(target, output);
		}
	}
}

/** Cada página del árbol de trabajo necesita su traducción y al revés. Las etiquetas ya no se pueden corregir. */
function checkTranslations(files) {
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

/** Último parche de cada versión menor con documentación, de la más nueva a la más antigua. */
function readReleases() {
	const tags = (git(['tag', '--list', 'v*'], { optional: true })?.toString() ?? '')
		.split('\n')
		.map((tag) => tag.match(/^v(\d+)\.(\d+)\.(\d+)$/))
		.filter(Boolean)
		.map(([tag, ...numbers]) => ({ tag, numbers: numbers.map(Number) }))
		.sort((a, b) => b.numbers[0] - a.numbers[0] || b.numbers[1] - a.numbers[1] || b.numbers[2] - a.numbers[2]);
	const found = new Map();
	for (const { tag, numbers } of tags) {
		const minor = `${numbers[0]}.${numbers[1]}`;
		if (found.has(minor)) continue;
		const files = git(['ls-tree', '-r', '-z', '--name-only', tag, '--', ...sourcePaths]).toString().split('\0').filter(Boolean);
		if (files.includes(introduction)) found.set(minor, { tag, minor, names: files });
	}
	return [...found.values()].map(({ tag, minor, names }) => ({ tag, minor, files: readTag(tag, names) }));
}

/** Contenido de los archivos de una etiqueta con un solo proceso de git. */
function readTag(tag, names) {
	const output = git(['cat-file', '--batch'], { input: names.map((name) => `${tag}:${name}\n`).join('') });
	const files = new Map();
	let offset = 0;
	for (const name of names) {
		const end = output.indexOf('\n', offset);
		const size = Number(output.subarray(offset, end).toString().split(' ')[2]);
		if (!Number.isInteger(size)) throw new Error(`No se puede leer ${tag}:${name}`);
		files.set(name, normalize(output.subarray(end + 1, end + 1 + size).toString('utf8')));
		offset = end + 1 + size + 1;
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
