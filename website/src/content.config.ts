import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

export const collections = {
	// Generado por scripts/sync-docs.mjs: <versión>/<idioma>/<ruta>.md.
	docs: defineCollection({
		loader: glob({
			base: './.generated/docs',
			pattern: '**/*.md',
			// El id por defecto quita el punto de "1.16".
			generateId: ({ entry }) => entry.replace(/\.md$/, ''),
		}),
		schema: z.object({
			title: z.string(),
			description: z.string().optional(),
			// Archivo de GitHub que se edita desde el enlace del pie de la página.
			// Las versiones antiguas no lo tienen: una etiqueta no se edita.
			editUrl: z.string().url().optional(),
		}),
	}),
};
