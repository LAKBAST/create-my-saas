import { lp, type Lang } from './i18n';
import { latest, pageByKey, type DocsKey, type DocsVersion } from './versions';

export const site = {
	name: 'create-my-saas',
	repo: 'https://github.com/LAKBAST/create-my-saas',
	org: 'https://github.com/LAKBAST',
	lakbast: 'https://lakbast.com',
	npm: 'https://www.npmjs.com/package/@lakbast/create-my-saas',
	store: 'https://tienda.lakbast.com/store',
	command: 'npx @lakbast/create-my-saas@latest my-saas --backend nestjs --frontend nextjs',
};

/** Ruta con el prefijo de despliegue (BASE_PATH). */
export const url = (path = '') => `${import.meta.env.BASE_URL.replace(/\/$/, '')}/${path.replace(/^\//, '')}`;

/** Ruta de una página en una versión, sin el prefijo de despliegue: en/v1.17/guides/templates/. */
export const docPath = (lang: Lang, path: string, version: DocsVersion = latest) => lp(lang, `${version.prefix}${path}/`);

/**
 * URL de una de las páginas marcadas con "key" en docs-nav.json, las que enlaza el
 * resto de la web. Cada versión tiene su ruta; si no la tiene, la de la última.
 */
export function docUrl(lang: Lang, key: DocsKey, version: DocsVersion = latest): string {
	const path = pageByKey(version, key)?.[lang];
	if (path) return url(docPath(lang, path, version));
	if (version === latest) throw new Error(`La versión ${latest.id} no tiene ninguna página "${key}" (${lang}) en su índice`);
	return docUrl(lang, key);
}
