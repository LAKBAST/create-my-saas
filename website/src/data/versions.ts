import { langs, type Lang } from './i18n';
import data from './versions.json';

// versions.json lo genera scripts/sync-docs.mjs a partir de las etiquetas de git.
// En cada página falta el idioma que esa versión no tiene.
export type DocsPage = Partial<Record<Lang, string>>;
export interface DocsVersion {
	/** "1.17", o "next" para lo que hay en main sin publicar. */
	id: string;
	/** Prefijo de sus rutas: vacío en la última, "v1.16/" en las demás. */
	prefix: string;
	latest: boolean;
	nav: Array<{ label: Record<Lang, string>; items: DocsPage[] }>;
}

export const versions = data as DocsVersion[];
export const latest = versions.find((version) => version.latest)!;

const pages = (version: DocsVersion) => version.nav.flatMap((group) => group.items);

export const hasPage = (version: DocsVersion, lang: Lang, path: string) => pages(version).some((page) => page[lang] === path);
export const hasLang = (version: DocsVersion, lang: Lang) => pages(version).some((page) => page[lang]);

/** La misma página en otra versión, si existe. */
export const samePage = (version: DocsVersion, page: DocsPage) =>
	pages(version).find((item) => (item.es && item.es === page.es) || (item.en && item.en === page.en));

/**
 * Destino al cambiar de versión: la misma página o, si no existe, la
 * introducción. En el otro idioma si esa versión no la tiene en el pedido.
 */
export function switchTarget(version: DocsVersion, page: DocsPage, lang: Lang): { lang: Lang; path: string } {
	const target = samePage(version, page) ?? pages(version)[0];
	const targetLang = target[lang] ? lang : langs.find((code) => target[code])!;
	return { lang: targetLang, path: target[targetLang]! };
}
