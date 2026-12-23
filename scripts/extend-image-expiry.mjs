#!/usr/bin/env node
/**
 * ONE-TIME repair (written 2026-12-18, not run by anyone yet): make every hosted signature image
 * that was stored BEFORE the images Worker dropped its 365-day expiry permanent.
 *
 * Why: until that Worker change, each stored image (`i:<key>`) and its dedupe entry (`h:<hash>`) in
 * the IMG KV namespace carried a 365-day expiry, and re-uploading the same image never renewed it.
 * The image URL sits inside sent and Apollo-sequenced emails, so the oldest logos would break from
 * about July 2027. New uploads no longer expire, and re-pushing a known image now makes it permanent,
 * but images nobody pushes again would still lapse. This script rewrites those entries with no expiry.
 *
 * What it touches (only these):
 *   - every `i:` key that still has an expiry: the same bytes and the same metadata (content type),
 *     written back with no expiry;
 *   - every `h:` key that still has an expiry: the same value, written back with no expiry.
 * It never touches `q:` keys (the daily upload counter, which is meant to expire), never deletes, and
 * never changes a value. Re-running it is safe: entries that no longer expire are skipped.
 *
 * Default is a DRY RUN: it only lists keys and reports counts and the earliest and latest expiry.
 * Writing needs --apply. Needs CLOUDFLARE_API_TOKEN in the environment, for the Workers' account; without it the
 * script stops and never falls back to a saved `wrangler login`. It prints counts and dates only, never a key name: the `i:` keys are
 * the secret random parts of the public image URLs.
 *
 * Safety: before writing anything back it checks what it read. An `i:` value must start with the signature of
 * a PNG, JPEG, GIF, WebP or BMP (the Worker's own upload allowlist), and an `h:` value must be a 32-character
 * hex key; anything else is skipped and counted, never rewritten. This guards against wrangler ever printing a
 * banner into the bytes. WRANGLER_LOG is left at its default: at 'error', wrangler 4.154 prints nothing at all to
 * stdout, not even the key list, so the script read zero keys (found on the first live dry run, 2026-12-18).
 *
 * Usage (from the repo root):
 *   node scripts/extend-image-expiry.mjs                      # dry run, read-only
 *   node scripts/extend-image-expiry.mjs --apply --limit 1    # first proof: rewrite ONE image, then open any
 *                                                             # email logo and check it still shows
 *   node scripts/extend-image-expiry.mjs --apply              # rewrite everything that still expires
 * Run it AFTER the new images Worker is deployed (so nothing it rewrites can be re-created with an expiry),
 * and when no one is mid-push if possible; a concurrent upload of the same image is harmless.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_DIR = join(REPO, 'worker-images');

/** The IMG namespace id, read from wrangler.toml so it is written down in one place only. */
export function namespaceId(toml = readFileSync(join(WORKER_DIR, 'wrangler.toml'), 'utf8')) {
	const block = toml.match(/\[\[kv_namespaces\]\][^[]*?binding\s*=\s*"IMG"[^[]*?\bid\s*=\s*"([0-9a-f]{32})"/);
	if (!block) throw new Error('could not find the IMG namespace id in worker-images/wrangler.toml');
	return block[1];
}

const day = (unixSeconds) => new Date(unixSeconds * 1000).toISOString().slice(0, 10);

/** Real command runner: the pinned wrangler of worker-images, never npx. Returns stdout as a Buffer. */
export function wranglerRunner(wrangler = join(WORKER_DIR, 'node_modules/.bin/wrangler')) {
	if (!process.env.CLOUDFLARE_API_TOKEN) throw new Error('Stopped: CLOUDFLARE_API_TOKEN is not set, so nothing was read or changed.');
	const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' };
	delete env.WRANGLER_LOG; // 'error' silences stdout entirely, key list included
	return (args) => execFileSync(wrangler, args, { cwd: WORKER_DIR, env, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

// First bytes of every type the Worker accepts (same list as worker-images/src/index.js MAGIC).
const SIGNATURES = [[0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8, 0xff], [0x47, 0x49, 0x46, 0x38], [0x52, 0x49, 0x46, 0x46], [0x42, 0x4d]];
export const looksLikeImage = (buf) => buf.length > 4 && SIGNATURES.some((sig) => sig.every((b, i) => buf[i] === b));
export const looksLikeKey = (buf) => /^[0-9a-f]{32}$/.test(buf.toString('utf8'));

function listPrefix(exec, ns, prefix) {
	const out = exec(['kv', 'key', 'list', '--namespace-id', ns, '--remote', '--prefix', prefix]).toString('utf8');
	const start = out.indexOf('[');
	const rows = JSON.parse(start < 0 ? '[]' : out.slice(start));
	if (!Array.isArray(rows)) throw new Error('unexpected key list reply');
	return rows;
}

/**
 * @param {{exec: (args: string[]) => Buffer, apply?: boolean, log?: (s: string) => void}} o
 * @returns the summary object (also logged)
 */
export function run({ exec, apply = false, limit = Infinity, log = console.log }) {
	const ns = namespaceId();
	const summary = { apply, images: { total: 0, expiring: 0, rewritten: 0, skipped: 0 }, hashes: { total: 0, expiring: 0, rewritten: 0, skipped: 0 } };
	const tmp = mkdtempSync(join(tmpdir(), 'img-expiry-'));
	try {
		for (const [prefix, bucket, label] of [['i:', summary.images, 'images'], ['h:', summary.hashes, 'dedupe entries']]) {
			const rows = listPrefix(exec, ns, prefix);
			const expiring = rows.filter((r) => r && typeof r.name === 'string' && r.name.startsWith(prefix) && Number.isFinite(r.expiration));
			bucket.total = rows.length;
			bucket.expiring = expiring.length;
			const times = expiring.map((r) => r.expiration).sort((a, b) => a - b);
			log(`${label}: ${rows.length} stored, ${expiring.length} still expire` + (times.length ? ` (earliest ${day(times[0])}, latest ${day(times[times.length - 1])})` : ''));
			if (!apply) continue;
			for (const r of expiring.slice(0, limit)) {
				try {
					const value = exec(['kv', 'key', 'get', r.name, '--namespace-id', ns, '--remote']);
					if (!(prefix === 'i:' ? looksLikeImage(value) : looksLikeKey(value))) throw new Error('the value read back is not what this entry should hold; left untouched');
					const file = join(tmp, 'value');
					writeFileSync(file, value);
					const args = ['kv', 'key', 'put', r.name, '--path', file, '--namespace-id', ns, '--remote'];
					if (r.metadata && typeof r.metadata === 'object') args.push('--metadata', JSON.stringify(r.metadata));
					// No --ttl and no --expiration: the entry is written back permanent.
					exec(args);
					bucket.rewritten++;
				} catch (err) {
					bucket.skipped++; // e.g. it expired between the list and the read: nothing to save
					log(`  skipped one ${prefix} entry: ${String(err.message || err).split('\n')[0].slice(0, 120)}`);
				}
			}
		}
		if (apply) {
			const left = ['i:', 'h:'].flatMap((p) => listPrefix(exec, ns, p)).filter((r) => Number.isFinite(r.expiration)).length;
			summary.stillExpiring = left;
			log(`done: rewrote ${summary.images.rewritten} images and ${summary.hashes.rewritten} dedupe entries; ${left} still expire` + (left ? (Number.isFinite(limit) ? ' (--limit was set)' : ' (re-run to retry)') : ''));
		} else {
			log('dry run: nothing was written. Add --apply to rewrite the entries above without an expiry.');
		}
		return summary;
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const at = args.indexOf('--limit');
	const limit = at < 0 ? Infinity : Number(args[at + 1]);
	const unknown = args.filter((a, i) => a !== '--apply' && a !== '--limit' && !(at >= 0 && i === at + 1));
	if (unknown.length || (at >= 0 && !(Number.isInteger(limit) && limit > 0))) {
		console.error('usage: node scripts/extend-image-expiry.mjs [--apply [--limit N]]');
		process.exit(2);
	}
	const s = run({ exec: wranglerRunner(), apply: args.includes('--apply'), limit });
	process.exit(s.apply && s.stillExpiring && limit === Infinity ? 1 : 0);
}
