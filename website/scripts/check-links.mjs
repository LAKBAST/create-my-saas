// Comprueba en dist/ los enlaces internos de todas las páginas, incluidas las
// de versiones antiguas: el destino existe y, si llevan #ancla, también la sección.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'dist');
const base = `/${(process.env.BASE_PATH ?? '').replace(/^\/|\/$/g, '')}/`.replace('//', '/');
const decode = (value) => value.replaceAll('&#38;', '&').replaceAll('&amp;', '&');

const files = new Set(readdirSync(dist, { recursive: true, withFileTypes: true })
	.filter((entry) => entry.isFile())
	.map((entry) => path.relative(dist, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')));
const html = new Map([...files].filter((file) => file.endsWith('.html')).map((file) => [file, readFileSync(path.join(dist, file), 'utf8')]));
const ids = new Map([...html].map(([file, content]) => [file, new Set([...content.matchAll(/\sid="([^"]*)"/g)].map((match) => decode(match[1])))]));

const errors = new Set();
let checked = 0;
for (const [file, content] of html) {
	const page = new URL(base + file.replace(/index\.html$/, ''), 'http://site');
	for (const [, attribute, raw] of content.matchAll(/\s(href|src)="([^"]*)"/g)) {
		const target = new URL(decode(raw), page);
		if (target.origin !== page.origin) continue;
		checked += 1;
		const report = (reason) => errors.add(`${page.pathname}: ${attribute}="${raw}" ${reason}`);
		if (!target.pathname.startsWith(base)) { report('sale de la ruta base'); continue; }
		const relative = decodeURIComponent(target.pathname.slice(base.length));
		const resolved = relative === '' || relative.endsWith('/') ? `${relative}index.html` : relative;
		if (!files.has(resolved)) { report('no existe'); continue; }
		const anchor = decodeURIComponent(target.hash.slice(1));
		if (anchor && html.has(resolved) && !ids.get(resolved).has(anchor)) report('apunta a una sección que no existe');
	}
}

if (errors.size) {
	console.error([...errors].join('\n'));
	console.error(`${errors.size} enlaces internos rotos.`);
	process.exit(1);
}
console.log(`${checked} enlaces internos comprobados en ${html.size} páginas.`);
