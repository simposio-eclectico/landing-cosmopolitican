#!/usr/bin/env node
/**
 * Crea un artículo de video (format: "video") a partir de una URL de YouTube.
 *
 * Obtiene título, canal, duración, fecha, keywords, miniatura y descripción
 * desde la página pública del video (sin API key) y genera
 * src/content/revista/{menuSection}/{slug}.mdx con la misma estructura que
 * src/content/revista/entrevistas/en-el-supermercado-el-sueldo-no-alcanza.mdx.
 *
 * Normalmente se invoca desde import-articulo.mjs cuando --source es una URL,
 * pero también funciona directo:
 *   node scripts/import-video-youtube.mjs --source "https://youtu.be/XXXX" [opciones]
 *
 * Opciones: --title, --author, --pub-date YYYY-MM-DD, --menu-section, --slug,
 *           --dry-run, --force, --project
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const SECTION_LABELS = {
	editorial: "Editorial",
	reportajes: "Reportajes",
	cronicas: "Crónicas",
	columnas: "Columnas",
	entrevistas: "Entrevistas",
	podcast: "Podcast",
	internacional: "Internacional",
	horoscopo: "Horóscopo",
	"voces-militantes": "Voces Militantes",
};

const DEFAULT_MENU_SECTION = "entrevistas";
const USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

export function isYoutubeUrl(value) {
	return /^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(value);
}

export function extractVideoId(url) {
	const parsed = new URL(url);

	if (parsed.hostname.endsWith("youtu.be")) {
		return parsed.pathname.slice(1).split("/")[0];
	}

	if (parsed.searchParams.get("v")) {
		return parsed.searchParams.get("v");
	}

	const match = parsed.pathname.match(/\/(?:embed|shorts|live)\/([\w-]{11})/);
	return match ? match[1] : "";
}

function slugify(text) {
	return text
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80)
		.replace(/-+$/g, "");
}

export function parseArgs(argv) {
	const options = { project: process.cwd(), dryRun: false, force: false };
	const valued = {
		"--source": "source",
		"--project": "project",
		"--title": "title",
		"--author": "author",
		"--pub-date": "pubDate",
		"--menu-section": "menuSection",
		"--slug": "slug",
	};

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];

		if (valued[arg]) {
			options[valued[arg]] = argv[index + 1] ?? "";
			index += 1;
		} else if (arg === "--dry-run") {
			options.dryRun = true;
		} else if (arg === "--force") {
			options.force = true;
		}
	}

	return options;
}

async function fetchText(url) {
	const response = await fetch(url, {
		headers: { "User-Agent": USER_AGENT, "Accept-Language": "es-CL,es;q=0.9" },
	});

	if (!response.ok) {
		throw new Error(`HTTP ${response.status} al pedir ${url}`);
	}

	return response.text();
}

function extractJsonObject(html, marker) {
	const start = html.indexOf(marker);

	if (start === -1) {
		return null;
	}

	const begin = html.indexOf("{", start);
	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let index = begin; index < html.length; index += 1) {
		const char = html[index];

		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}

		if (char === '"') inString = true;
		else if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) {
				return JSON.parse(html.slice(begin, index + 1));
			}
		}
	}

	return null;
}

async function fetchVideoData(videoId) {
	const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
	const html = await fetchText(watchUrl);
	const player = extractJsonObject(html, "ytInitialPlayerResponse");
	const details = player?.videoDetails;

	if (!details) {
		throw new Error(
			"No pude leer los datos del video (¿es privado, borrado o con restricción de edad?)",
		);
	}

	const microformat = player.microformat?.playerMicroformatRenderer ?? {};

	return {
		watchUrl,
		title: details.title,
		channel: details.author,
		description: (details.shortDescription ?? "").replace(/\r\n/g, "\n"),
		lengthSeconds: Number(details.lengthSeconds ?? 0),
		keywords: details.keywords ?? [],
		publishDate: (
			microformat.publishDate ??
			microformat.uploadDate ??
			""
		).slice(0, 10),
	};
}

async function downloadThumbnail(videoId) {
	for (const quality of ["maxresdefault", "sddefault", "hqdefault"]) {
		const response = await fetch(
			`https://i.ytimg.com/vi/${videoId}/${quality}.jpg`,
			{ headers: { "User-Agent": USER_AGENT } },
		);

		if (response.ok) {
			return Buffer.from(await response.arrayBuffer());
		}
	}

	throw new Error("No pude descargar la miniatura del video");
}

function formatDuration(totalSeconds) {
	if (totalSeconds >= 60) {
		return `${Math.round(totalSeconds / 60)} min`;
	}

	return `0:${String(totalSeconds).padStart(2, "0")}`;
}

const yamlString = (value) =>
	`"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

// Evita que llaves y "<" de la descripción rompan el parser de MDX.
const escapeMdx = (text) => text.replace(/[{}<]/g, (char) => `\\${char}`);

function buildSummary(paragraphs) {
	const first = (paragraphs[0] ?? "").replace(/\s*\n\s*/g, " ").trim();

	if (first.length <= 320) {
		return first;
	}

	const cut = first.slice(0, 320);
	const lastStop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "));

	return lastStop > 120
		? cut.slice(0, lastStop + 1)
		: `${cut.slice(0, cut.lastIndexOf(" "))}…`;
}

export async function importYoutubeVideo(options) {
	const videoId = extractVideoId(options.source);

	if (!videoId) {
		throw new Error(`No pude extraer el ID de video de ${options.source}`);
	}

	const menuSection = options.menuSection || DEFAULT_MENU_SECTION;

	if (!SECTION_LABELS[menuSection]) {
		throw new Error(
			`menuSection inválido: ${menuSection} (válidos: ${Object.keys(SECTION_LABELS).join(", ")})`,
		);
	}

	console.log(`▶ Leyendo YouTube: ${videoId}`);
	const video = await fetchVideoData(videoId);

	const title = options.title || video.title;
	const slug = options.slug || slugify(title);
	const author = options.author || video.channel;
	const pubDate = options.pubDate || video.publishDate;
	const paragraphs = video.description
		.split(/\n{2,}/)
		.map((paragraph) => paragraph.trim())
		.filter(Boolean);
	const summary = buildSummary(paragraphs);
	const tags = ["video", ...video.keywords.slice(0, 6)];

	const mdxPath = join(
		options.project,
		"src",
		"content",
		"revista",
		menuSection,
		`${slug}.mdx`,
	);
	const imageFile = "portada.jpg";
	const imagePath = join(
		options.project,
		"src",
		"assets",
		"revista",
		"imagenes",
		slug,
		imageFile,
	);

	if (existsSync(mdxPath) && !options.force) {
		throw new Error(`Ya existe ${mdxPath} (usa --force para sobrescribir)`);
	}

	const frontmatter = [
		"---",
		`title: ${yamlString(title)}`,
		`author: ${yamlString(author)}`,
		`pubDate: ${pubDate}`,
		'category: "Contenido audiovisual"',
		`section: ${yamlString(SECTION_LABELS[menuSection])}`,
		`menuSection: ${yamlString(menuSection)}`,
		`tags: [${tags.map(yamlString).join(", ")}]`,
		`summary: ${yamlString(summary)}`,
		`image: ../../../assets/revista/imagenes/${slug}/${imageFile}`,
		`imageAlt: ${yamlString(`Miniatura del video «${title}»`)}`,
		'theme: "default"',
		`slug: ${yamlString(slug)}`,
		'format: "video"',
		`duration: ${yamlString(formatDuration(video.lengthSeconds))}`,
		`videoUrl: ${yamlString(video.watchUrl)}`,
		"---",
	].join("\n");

	const body = paragraphs.map(escapeMdx).join("\n\n");
	const mdx = `${frontmatter}\n\n${body}\n`;

	console.log(`\n📄 ${menuSection}/${slug}.mdx`);
	console.log(`   título:   ${title}`);
	console.log(`   autor:    ${author} (canal de YouTube)`);
	console.log(`   fecha:    ${pubDate}`);
	console.log(`   duración: ${formatDuration(video.lengthSeconds)}`);
	console.log(`   resumen:  ${summary.slice(0, 100)}…`);

	if (options.dryRun) {
		console.log("\n(dry-run: no se escribió nada)");
		return;
	}

	const thumbnail = await downloadThumbnail(videoId);

	mkdirSync(dirname(mdxPath), { recursive: true });
	mkdirSync(dirname(imagePath), { recursive: true });
	writeFileSync(mdxPath, mdx);
	writeFileSync(imagePath, thumbnail);

	console.log(`✓ ${mdxPath}`);
	console.log(`✓ ${imagePath}`);
	console.log("\n✓ Importación de video completada");
	console.log(
		"  Revisa autor (por defecto el canal), fecha y resumen; agrega transcriptionFragments si corresponde.",
	);
}

// Ejecución directa
if (import.meta.url === `file://${process.argv[1]}`) {
	try {
		const options = parseArgs(process.argv.slice(2));

		if (!options.source || !isYoutubeUrl(options.source)) {
			throw new Error("Falta --source con una URL de YouTube");
		}

		await importYoutubeVideo(options);
	} catch (error) {
		console.error(`✗ ${error.message}`);
		process.exit(1);
	}
}
