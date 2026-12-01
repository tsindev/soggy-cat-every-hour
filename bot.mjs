#!/usr/bin/env node
/**
 * SOGGY CAT EVERY HOUR
 *
 * Posts one picture or video from media/ to xitter.space through Xitter's
 * public JSON API (https://xitter.space/api documents it, /api/v1 is the base).
 * One run posts one file; .github/workflows/post.yml runs it every hour.
 *
 * Which file goes out is random but never repeats until everything has been
 * posted once: the file list is shuffled once with a fixed seed (so every run
 * agrees on the order without storing it), and state.json remembers how far
 * down that shuffled order we are. A delayed or skipped run just moves on to the
 * next file. state.json also keys the last post to the hour, so a second run in
 * the same hour is skipped instead of posting twice.
 *
 * Env:
 *   XITTER_TOKEN      read-and-write token from <instance>/account/api (required)
 *   XITTER_BASE       instance address, default https://xitter.space
 *   MEDIA_DIR         folder of pictures and videos, default "media"
 *   STATE_FILE        where the last post is recorded, default "state.json"
 *   CAPTION_TEMPLATE  caption for each post; {name} is the file name without its
 *                     extension, default "{name}" (set to "" for no caption)
 *
 * Flags: --dry-run (pick and print, no network), --force (post even if this hour
 * already posted), --help.
 */

import { readFile, writeFile, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, extname, resolve } from "node:path";

const HOUR_MS = 60 * 60 * 1000;
// Fixed seed for the shuffle: the order is random-looking but identical on every
// machine and every run, so the cursor in state.json means the same thing
// everywhere. Change it to reshuffle the whole cycle.
const ORDER_SEED = 0x50c0ffee;
const SIMPLE_UPLOAD_MAX = 16 * 1024 * 1024; // the API's whole-body request limit
const SEGMENT_BYTES = 5 * 1024 * 1024; // the API's per-segment limit
const PROCESSING_TIMEOUT_MS = 6 * 60 * 1000;
const ATTEMPTS = 3;

const MIME = {
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".png": "image/png",
	".gif": "image/gif",
	".webp": "image/webp",
	".mp4": "video/mp4",
	".m4v": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
};

const PENDING = new Set(["pending", "in_progress", "uploading"]);

const flags = new Set(process.argv.slice(2));
const dryRun = flags.has("--dry-run");
const force = flags.has("--force");

const token = (process.env.XITTER_TOKEN ?? "").trim();
const apiBase =
	((process.env.XITTER_BASE ?? "").trim() || "https://xitter.space")
		.replace(/\/+$/, "")
		.replace(/\/api\/v1$/, "") + "/api/v1";
const mediaDir = resolve(process.env.MEDIA_DIR || "media");
const stateFile = resolve(process.env.STATE_FILE || "state.json");
const captionTemplate = process.env.CAPTION_TEMPLATE ?? "{name}";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function help() {
	console.log(`Usage: node bot.mjs [--dry-run] [--force]

Posts the hour's file from ${mediaDir} to ${apiBase}.

  --dry-run  print the file and caption, without contacting the instance
  --force    post even if this hour already posted (state.json says so)

Environment: XITTER_TOKEN (required), XITTER_BASE, MEDIA_DIR, STATE_FILE,
CAPTION_TEMPLATE.`);
}

function caption(file) {
	const name = basename(file, extname(file))
		.replace(/\s*\((hq|uncropped|caption)\)\s*$/i, "")
		.replace(/_S\b/g, "'S")
		.replace(/_/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return captionTemplate.replaceAll("{name}", name).trim();
}

async function request(method, path, { json, body, contentType } = {}) {
	const headers = { authorization: `Bearer ${token}` };
	let payload;
	if (json !== undefined) {
		headers["content-type"] = "application/json";
		payload = JSON.stringify(json);
	} else if (body !== undefined) {
		headers["content-type"] = contentType;
		payload = body;
	}
	for (let attempt = 1; ; attempt++) {
		let res;
		try {
			res = await fetch(apiBase + path, {
				method,
				headers,
				body: payload,
				signal: AbortSignal.timeout(120_000),
			});
		} catch (err) {
			const why = err.cause?.code ? `${err.message} (${err.cause.code})` : err.message;
			if (attempt >= ATTEMPTS) throw new Error(`${method} ${apiBase}${path}: ${why}`);
			await sleep(attempt * 2_000);
			continue;
		}
		const text = await res.text();
		let parsed = null;
		try {
			parsed = text ? JSON.parse(text) : null;
		} catch {
			parsed = null;
		}
		if (res.ok) return parsed;
		const message = parsed?.error ?? text.slice(0, 300) ?? res.statusText;
		if ((res.status === 429 || res.status >= 500) && attempt < ATTEMPTS) {
			const retryAfter = Number(res.headers.get("retry-after"));
			const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) : attempt * 5;
			console.log(`  ${method} ${path} → ${res.status}; retrying in ${wait}s`);
			await sleep(wait * 1000);
			continue;
		}
		throw new Error(`${method} ${path} → ${res.status}: ${message}`);
	}
}

// An upload reports "pending" while the instance converts video; /posts only
// accepts it once it is "succeeded".
async function settle(media) {
	let current = media;
	const deadline = Date.now() + PROCESSING_TIMEOUT_MS;
	while (current.processing && PENDING.has(current.processing)) {
		if (Date.now() > deadline) {
			throw new Error(`media ${current.media_id} was still processing after ${PROCESSING_TIMEOUT_MS / 60_000} minutes`);
		}
		const wait = Math.max(1, Number(current.check_after_secs) || 3);
		console.log(`  processing (${current.processing}); checking again in ${wait}s`);
		await sleep(wait * 1000);
		current = (await request("GET", `/media/${current.media_id}`))?.data ?? current;
	}
	if (current.processing === "failed") {
		throw new Error(`media ${current.media_id} failed to process: ${current.error ?? "no reason given"}`);
	}
	if (current.processing && current.processing !== "succeeded") {
		throw new Error(`media ${current.media_id} is ${current.processing}, not succeeded`);
	}
	return current;
}

async function upload(file, bytes, mime) {
	if (!mime.startsWith("video/") && bytes.length <= SIMPLE_UPLOAD_MAX) {
		console.log(`  uploading ${bytes.length} bytes in one request`);
		const out = await request("POST", "/media", { body: bytes, contentType: mime });
		const media = out?.data;
		if (!media?.media_id) throw new Error("POST /media did not return a media_id");
		return settle(media);
	}

	// Chunked upload: the documented path for video and for files over 16 MiB.
	const started = await request("POST", "/media/uploads", {
		json: { media_type: mime, total_bytes: bytes.length },
	});
	const media = started?.data;
	if (!media?.media_id) throw new Error("POST /media/uploads did not return a media_id");
	const id = media.media_id;
	const segmentSize = Math.min(Number(media.max_segment_bytes) || SEGMENT_BYTES, SEGMENT_BYTES);
	const count = Math.ceil(bytes.length / segmentSize);
	for (let i = 0; i < count; i++) {
		const chunk = bytes.subarray(i * segmentSize, Math.min((i + 1) * segmentSize, bytes.length));
		console.log(`  uploading segment ${i + 1}/${count} (${chunk.length} bytes)`);
		await request("POST", `/media/${id}/segments/${i}`, {
			body: chunk,
			contentType: "application/octet-stream",
		});
	}
	const done = await request("POST", `/media/${id}/finalize`);
	return settle({ ...(done?.data ?? {}), media_id: id });
}

// Seeded Fisher-Yates (mulberry32): a shuffled order that does not depend on
// the sorted file names, so the posts do not run in alphabetical clumps.
function shuffled(files) {
	let seed = ORDER_SEED >>> 0;
	const random = () => {
		seed = (seed + 0x6d2b79f5) >>> 0;
		let t = seed;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const order = files.slice();
	for (let i = order.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		[order[i], order[j]] = [order[j], order[i]];
	}
	return order;
}

async function readState() {
	if (!existsSync(stateFile)) return null;
	try {
		return JSON.parse(await readFile(stateFile, "utf8"));
	} catch {
		return null;
	}
}

async function main() {
	if (flags.has("--help") || flags.has("-h")) {
		help();
		return;
	}
	if (!existsSync(mediaDir)) throw new Error(`No media folder at ${mediaDir}`);
	if (!dryRun && !token) {
		throw new Error("Set XITTER_TOKEN to a read-and-write token from <instance>/account/api (see README.md).");
	}

	const files = (await readdir(mediaDir))
		.filter((f) => MIME[extname(f).toLowerCase()])
		.sort();
	if (!files.length) throw new Error(`No pictures or videos in ${mediaDir}`);

	const order = shuffled(files);
	const state = await readState();

	// Where we are in the shuffled order. Older state files only named the last
	// file, so start right after it instead of risking a repeat.
	let cursor;
	if (Number.isInteger(state?.cursor)) {
		cursor = ((state.cursor % order.length) + order.length) % order.length;
	} else if (state?.file) {
		const last = order.indexOf(state.file);
		cursor = last < 0 ? 0 : (last + 1) % order.length;
	} else {
		cursor = 0;
	}

	const slot = Math.floor(Date.now() / HOUR_MS);
	const file = order[cursor];
	const filePath = resolve(mediaDir, file);
	const mime = MIME[extname(file).toLowerCase()];
	const size = (await stat(filePath)).size;
	const text = caption(file);

	if (!force && state?.slot === slot) {
		console.log(`Already posted ${state.file} this hour (${state.at}). Nothing to do.`);
		return;
	}

	console.log(
		`Hour ${slot}: ${file} (${mime}, ${size} bytes) of ${files.length} files` +
			`${text ? ` — caption: ${JSON.stringify(text)}` : " — no caption"}`,
	);

	if (dryRun) {
		console.log("Dry run: nothing uploaded, nothing posted.");
		return;
	}

	const me = await request("GET", "/me");
	console.log(`  signed in as @${me?.data?.screen_name ?? "?"}`);

	const media = await upload(file, await readFile(filePath), mime);
	console.log(`  media ${media.media_id} ready`);

	const post = await request("POST", "/posts", {
		json: { text, media_ids: [String(media.media_id)] },
	});
	const posted = post?.data;
	if (!posted?.id) throw new Error("POST /posts did not return a post");

	await writeFile(
		stateFile,
		JSON.stringify(
			{
				slot,
				cursor: (cursor + 1) % order.length,
				file,
				mediaId: String(media.media_id),
				postId: String(posted.id),
				url: posted.url ?? null,
				at: new Date().toISOString(),
			},
			null,
			"\t",
		) + "\n",
	);
	console.log(`Posted ${file} → ${posted.url ?? `id ${posted.id}`}`);
}

main().catch((err) => {
	console.error(`Failed: ${err.message}`);
	process.exitCode = 1;
});
