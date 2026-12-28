import { lp, type Lang } from './i18n';
import { hasPage, latest, type DocsVersion } from './versions';

export const site = {
	name: 'create-my-saas',
	repo: 'https://github.com/LAKBAST/create-my-saas',
	org: 'https://github.com/LAKBAST',
	lakbast: 'https://lakbast.com',
	npm: 'https://www.npmjs.com/package/@lakbast/create-my-saas',
	store: 'https://tienda.lakbast.com/store',
	command: 'npx @lakbast/create-my-saas@latest my-saas --backend nestjs --frontend nextjs',
};

type Page = Record<Lang, string>;

/** Páginas de documentación enlazadas desde la cabecera y el pie. El índice completo está en docs-nav.json. */
export const docLinks = {
	home: { es: 'empezar/introduccion', en: 'getting-started/introduction' },
	quickStart: { es: 'empezar/quick-start', en: 'getting-started/quick-start' },
	templates: { es: 'guias/plantillas', en: 'guides/templates' },
	cli: { es: 'referencia/cli-usage', en: 'reference/cli-usage' },
	contributing: { es: 'referencia/contributing', en: 'reference/contributing' },
} satisfies Record<string, Page>;

/** Ruta con el prefijo de despliegue (BASE_PATH). */
export const url = (path = '') => `${import.meta.env.BASE_URL.replace(/\/$/, '')}/${path.replace(/^\//, '')}`;

/** Ruta de una página en una versión, sin el prefijo de despliegue: en/v1.17/guides/templates/. */
export const docPath = (lang: Lang, path: string, version: DocsVersion = latest) => lp(lang, `${version.prefix}${path}/`);

/** URL de una página de la documentación en un idioma. Si la versión no la tiene, la de la última. */
export const docUrl = (lang: Lang, page: Page, version: DocsVersion = latest) =>
	url(docPath(lang, page[lang], hasPage(version, lang, page[lang]) ? version : latest));
