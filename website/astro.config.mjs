// @ts-check
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

// El sitio se publica en la raíz del dominio propio; las variables permiten
// adaptar el origen y la ruta base para otros despliegues.
const site = process.env.SITE_URL ?? 'https://createmysaas.dev';
const base = process.env.BASE_PATH ?? '/';

const website = path.dirname(fileURLToPath(import.meta.url));

// En `npm run dev`, regenera la documentación al guardar cualquiera de sus fuentes.
const liveDocs = {
	name: 'live-docs',
	hooks: {
		/** @param {{ server: import('vite').ViteDevServer }} options */
		'astro:server:setup': ({ server }) => {
			const sources = ['../docs', '../CONTRIBUTING.md', 'src/content/docs', 'src/data/docs-nav.json'].map((source) => path.join(website, source));
			let running = false;
			let pending = false;
			const sync = () => {
				if (running) { pending = true; return; }
				running = true;
				pending = false;
				// Un error, como una traducción que aún falta, se ve en la terminal y no para el servidor.
				spawn(process.execPath, ['scripts/sync-docs.mjs'], { cwd: website, stdio: 'inherit' }).on('close', () => {
					running = false;
					if (pending) sync();
				});
			};
			server.watcher.add(sources);
			server.watcher.on('all', (_, file) => {
				const absolute = path.resolve(website, file);
				if (sources.some((source) => absolute === source || absolute.startsWith(source + path.sep))) sync();
			});
		},
	},
};

export default defineConfig({
	site,
	base,
	trailingSlash: 'always',
	// Solo la última versión de la documentación va en el sitemap.
	integrations: [liveDocs, sitemap({ filter: (page) => !/\/(?:v\d+\.\d+|next)\//.test(page) })],
	markdown: {
		// Cada token lleva su color claro y oscuro; global.css elige según el tema.
		shikiConfig: {
			themes: { light: 'github-light', dark: 'github-dark' },
			defaultColor: false,
			wrap: true,
		},
	},
});
