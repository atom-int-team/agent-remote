/**
 * Emit .br and .gz beside every compressible build artifact.
 *
 * Compression happens once, here, rather than per request on the hub. That is
 * the whole point: the hub may be sharing a single core with several other
 * people's hubs, and gzipping the same 60 kB bundle for every phone that opens
 * the app is CPU spent to send bytes that were identical every time. Brotli at
 * quality 11 is far too slow to do on the fly and is exactly right to do here.
 *
 * The hub picks a variant with a plain existence check (packages/hub/src/http.ts),
 * so a dist tree built before this script existed simply serves the raw file —
 * nothing breaks, it is only bigger.
 */

import { constants, brotliCompressSync, gzipSync } from "node:zlib";
import { readdirSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");

/** Text formats only. A PNG or a woff2 is already compressed; a second pass grows it. */
const COMPRESSIBLE = new Set([".js", ".mjs", ".css", ".html", ".json", ".webmanifest", ".svg", ".txt", ".map"]);

/**
 * Below this, the saving is not worth a second file on disk and a second
 * existence check on every request. The icons and the manifest live here.
 */
const MIN_BYTES = 1024;

function* walk(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) yield* walk(path);
		else if (entry.isFile()) yield path;
	}
}

let files = 0;
let raw = 0;
let br = 0;
let gz = 0;

for (const path of walk(DIST)) {
	const ext = extname(path).toLowerCase();
	// Stale variants from an earlier build whose source has since been renamed
	// would be served forever; the fingerprint is in the name, so just drop any
	// we find and re-emit the ones that are still wanted.
	if (ext === ".br" || ext === ".gz") {
		rmSync(path, { force: true });
		continue;
	}
	if (!COMPRESSIBLE.has(ext)) continue;

	const source = readFileSync(path);
	if (source.length < MIN_BYTES) continue;

	const brotli = brotliCompressSync(source, {
		params: {
			[constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
			// Lets the encoder size its window to the input instead of guessing.
			[constants.BROTLI_PARAM_SIZE_HINT]: source.length,
		},
	});
	const gzip = gzipSync(source, { level: 9 });

	files++;
	raw += source.length;

	// A variant that came out bigger than the original is not written, so the
	// hub's existence check keeps serving the raw file for it.
	if (brotli.length < source.length) {
		writeFileSync(`${path}.br`, brotli);
		br += brotli.length;
	} else br += source.length;

	if (gzip.length < source.length) {
		writeFileSync(`${path}.gz`, gzip);
		gz += gzip.length;
	} else gz += source.length;

	const name = relative(DIST, path);
	console.log(
		`  ${name.padEnd(34)} ${kb(source.length).padStart(9)}  br ${kb(brotli.length).padStart(9)}  gz ${kb(gzip.length).padStart(9)}`,
	);
}

function kb(bytes) {
	return `${(bytes / 1024).toFixed(1)} kB`;
}

console.log(
	`precompress: ${files} file${files === 1 ? "" : "s"}, ${kb(raw)} → ${kb(br)} brotli / ${kb(gz)} gzip`,
);
