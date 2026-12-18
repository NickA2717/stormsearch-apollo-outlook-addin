// Stored images must outlive the emails that point at them (2026-12-18). Before this, every image and its
// dedupe entry carried a 365-day KV expiry that a re-upload never renewed, so logos in sent and sequenced
// emails would break from about July 2027. Also covers the one-time script that extends the old ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { run as extendExpiry, namespaceId } from '../../scripts/extend-image-expiry.mjs';
import { context, fakeKey, stubFetch } from '../../worker/tests/helpers.mjs';

const BASE = 'https://apollo-addin-images.example';
const TEAM = 'team-firm';
const PNG = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

// A KV namespace in memory that remembers each write's options, like the real one remembers an expiry.
function kv() {
	const m = new Map();
	return {
		m,
		get: async (k) => (m.has(k) ? m.get(k).value : null),
		getWithMetadata: async (k) => (m.has(k) ? { value: m.get(k).value, metadata: m.get(k).metadata } : { value: null, metadata: null }),
		put: async (k, value, opts = {}) => void m.set(k, { value, metadata: opts.metadata, ttl: opts.expirationTtl, expiration: opts.expiration }),
	};
}
const stub = () => stubFetch(() => Response.json({ user: { team_id: TEAM } }));
const upload = (env) =>
	worker.fetch(new Request(BASE + '/img', { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Api-Key': fakeKey() }, body: PNG() }), env, context());

test('a new upload is stored with no expiry; only the daily counter still expires', async () => {
	const env = { IMG: kv(), FIRM_TEAM_ID: TEAM };
	const s = stub();
	try {
		const res = await upload(env);
		assert.equal(res.status, 200);
		assert.equal((await res.json()).deduped, false);
	} finally {
		s.restore();
	}
	const entries = [...env.IMG.m.entries()];
	const images = entries.filter(([k]) => k.startsWith('i:') || k.startsWith('h:'));
	assert.equal(images.length, 2);
	for (const [k, v] of images) assert.equal(v.ttl, undefined, `${k.slice(0, 2)} must not expire`);
	const quota = entries.filter(([k]) => k.startsWith('q:'));
	assert.equal(quota.length, 1);
	assert.equal(quota[0][1].ttl, 2 * 24 * 3600);
});

test('re-uploading an image stored under the old 365-day rule makes it permanent, and the reply is unchanged', async () => {
	const env = { IMG: kv(), FIRM_TEAM_ID: TEAM };
	const s = stub();
	let first, again;
	try {
		first = await upload(env);
		// Pretend both entries are from before the change: they carry the old expiry.
		for (const v of env.IMG.m.values()) if (v.ttl === undefined && v.metadata !== undefined) v.ttl = 365 * 24 * 3600;
		env.IMG.m.get([...env.IMG.m.keys()].find((k) => k.startsWith('h:'))).ttl = 365 * 24 * 3600;
		again = await upload(env);
	} finally {
		s.restore();
	}
	const a = await first.json();
	const b = await again.json();
	assert.equal(b.deduped, true);
	assert.equal(b.url, a.url, 'the same public URL comes back, so emails already sent keep working');
	for (const [k, v] of env.IMG.m) if (!k.startsWith('q:')) assert.equal(v.ttl, undefined, `${k.slice(0, 2)} no longer expires`);
	assert.deepEqual(env.IMG.m.get(`i:${a.url.split('/').pop()}`).metadata, { ct: 'image/png' });
});

test('a re-upload restores an image whose own entry lapsed while its dedupe entry survived', async () => {
	const env = { IMG: kv(), FIRM_TEAM_ID: TEAM };
	const s = stub();
	let url;
	try {
		url = (await (await upload(env)).json()).url;
		env.IMG.m.delete(`i:${url.split('/').pop()}`);
		const res = await upload(env);
		assert.equal((await res.json()).url, url);
	} finally {
		s.restore();
	}
	const served = await worker.fetch(new Request(url), env, context());
	assert.equal(served.status, 200);
	assert.deepEqual([...new Uint8Array(await served.arrayBuffer())], [...PNG()]);
});

test('a KV failure while renewing a known image does not turn the 200 into an error', async () => {
	const env = { IMG: kv(), FIRM_TEAM_ID: TEAM };
	const s = stub();
	try {
		await upload(env);
		const put = env.IMG.put;
		env.IMG.put = async (k, ...rest) => {
			if (k.startsWith('i:')) throw new Error('kv down');
			return put(k, ...rest);
		};
		const res = await upload(env);
		assert.equal(res.status, 200);
		assert.equal((await res.json()).deduped, true);
	} finally {
		s.restore();
	}
});

// ---- the one-time script, against a fake wrangler ----

function fakeWrangler(seed) {
	const store = new Map(Object.entries(seed)); // name -> { value: Buffer, metadata, expiration }
	const calls = [];
	const exec = (args) => {
		calls.push(args);
		assert.ok(args.includes('--remote') && args.includes('--namespace-id'));
		if (args[1] === 'key' && args[2] === 'list') {
			const prefix = args[args.indexOf('--prefix') + 1];
			const rows = [...store].filter(([k]) => k.startsWith(prefix)).map(([name, v]) => ({ name, ...(v.expiration ? { expiration: v.expiration } : {}), ...(v.metadata ? { metadata: v.metadata } : {}) }));
			return Buffer.from('some banner\n' + JSON.stringify(rows));
		}
		if (args[1] === 'key' && args[2] === 'get') return store.get(args[3]).value;
		if (args[1] === 'key' && args[2] === 'put') {
			assert.ok(!args.includes('--ttl') && !args.includes('--expiration'), 'never sets an expiry');
			store.set(args[3], { value: readFileSync(args[args.indexOf('--path') + 1]), metadata: args.includes('--metadata') ? JSON.parse(args[args.indexOf('--metadata') + 1]) : undefined });
			return Buffer.from('');
		}
		throw new Error('unexpected command ' + args.join(' '));
	};
	return { store, calls, exec };
}

const png = (...rest) => Buffer.from([0x89, 0x50, 0x4e, 0x47, ...rest]);
const soon = 1_800_000_000; // 2027-01-15
const seed = () => ({
	['i:' + 'a'.repeat(32)]: { value: png(1, 2, 3), metadata: { ct: 'image/png' }, expiration: soon },
	['i:' + 'b'.repeat(32)]: { value: Buffer.from([0xff, 0xd8, 0xff, 4, 5]), metadata: { ct: 'image/jpeg' }, expiration: soon + 86400 },
	['i:' + 'c'.repeat(32)]: { value: png(6), metadata: { ct: 'image/gif' } }, // already permanent
	['h:' + 'd'.repeat(64)]: { value: Buffer.from('a'.repeat(32)), expiration: soon },
	['q:2026-12-18']: { value: Buffer.from('3'), expiration: soon }, // the quota counter must keep expiring
});

test('script, dry run: reads and reports, writes nothing', () => {
	const f = fakeWrangler(seed());
	const lines = [];
	const s = extendExpiry({ exec: f.exec, log: (l) => lines.push(l) });
	assert.deepEqual([s.images.total, s.images.expiring, s.hashes.expiring], [3, 2, 1]);
	assert.ok(f.calls.every((c) => c[2] === 'list'), 'only list calls');
	assert.ok(lines.some((l) => /nothing was written/.test(l)));
	assert.ok(!lines.join('\n').includes('a'.repeat(32)), 'no key name is printed');
});

test('script, --apply: rewrites only the expiring i: and h: entries, keeps bytes and content type, leaves q: alone, and is idempotent', () => {
	const f = fakeWrangler(seed());
	const lines = [];
	const s = extendExpiry({ exec: f.exec, apply: true, log: (l) => lines.push(l) });
	assert.deepEqual([s.images.rewritten, s.hashes.rewritten, s.stillExpiring], [2, 1, 0]);
	const puts = f.calls.filter((c) => c[2] === 'put').map((c) => c[3]).sort();
	assert.deepEqual(puts, ['h:' + 'd'.repeat(64), 'i:' + 'a'.repeat(32), 'i:' + 'b'.repeat(32)]);
	assert.deepEqual([...f.store.get('i:' + 'b'.repeat(32)).value], [0xff, 0xd8, 0xff, 4, 5]);
	assert.deepEqual(f.store.get('i:' + 'b'.repeat(32)).metadata, { ct: 'image/jpeg' });
	assert.equal(f.store.get('h:' + 'd'.repeat(64)).value.toString(), 'a'.repeat(32));
	assert.ok(!lines.join('\n').includes('b'.repeat(32)), 'no key name is printed');
	const before = f.calls.length;
	const again = extendExpiry({ exec: f.exec, apply: true, log: () => {} });
	assert.equal(again.images.expiring, 0);
	assert.ok(f.calls.slice(before).every((c) => c[2] === 'list'), 'a second run writes nothing');
});

test('script: an entry that lapses between the list and the read is skipped, not fatal', () => {
	const f = fakeWrangler(seed());
	const real = f.exec;
	f.exec = (args) => {
		if (args[2] === 'get' && args[3].startsWith('i:b')) throw new Error('Error: key not found\nstack');
		return real(args);
	};
	const s = extendExpiry({ exec: f.exec, apply: true, log: () => {} });
	assert.equal(s.images.skipped, 1);
	assert.equal(s.images.rewritten, 1);
});

test('script refuses to write back a value that is not an image, or a dedupe entry that is not a key', () => {
	const f = fakeWrangler(seed());
	const real = f.exec;
	f.exec = (args) => (args[2] === 'get' ? Buffer.concat([Buffer.from('Resource location: remote\n'), real(args)]) : real(args));
	const s = extendExpiry({ exec: f.exec, apply: true, log: () => {} });
	assert.deepEqual([s.images.rewritten, s.images.skipped, s.hashes.rewritten, s.hashes.skipped], [0, 2, 0, 1]);
	assert.ok(f.calls.every((c) => c[2] !== 'put'), 'nothing was written');
});

test('script --limit 1 rewrites exactly one image and one dedupe entry at most', () => {
	const f = fakeWrangler(seed());
	const s = extendExpiry({ exec: f.exec, apply: true, limit: 1, log: () => {} });
	assert.deepEqual([s.images.rewritten, s.hashes.rewritten], [1, 1]);
	assert.equal(s.stillExpiring, 1);
});

test('script reads the IMG namespace id from wrangler.toml', () => {
	assert.match(namespaceId(), /^[0-9a-f]{32}$/);
	assert.equal(namespaceId('[[kv_namespaces]]\nbinding = "IMG"\nid = "' + 'e'.repeat(32) + '"\n'), 'e'.repeat(32));
	assert.throws(() => namespaceId('name = "x"'));
});
