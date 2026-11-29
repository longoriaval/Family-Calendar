// Security tests for the FamCast API, run with: node test/security.mjs
import assert from 'node:assert/strict';
import { makeApi, cleanSettings } from '../lib/api.mjs';
import { memoryStore } from '../lib/store.mjs';

let clock = 1_800_000_000_000;
const store = memoryStore();
const api = makeApi(store, { now: () => clock, origin: 'https://famcast.test' });

async function callWith(handler, method, path, body, headers = {}) {
  const res = await handler(new Request('https://famcast.test' + path, {
    method,
    headers: Object.assign({ 'content-type': 'application/json' }, headers),
    body: body == null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  }));
  return { status: res.status, headers: res.headers, body: await res.json() };
}
const call = (...a) => callWith(api, ...a);
const auth = (t) => ({ authorization: 'Bearer ' + t });
const dev = (k) => ({ 'x-famcast-device': k });

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('  ok  ' + name); }

async function newFamily(name) { return (await call('POST', '/api/family', { familyName: name })).body; }
async function pairTv(token, name = 'TV') {
  const s = (await call('POST', '/api/pair/start', { deviceName: name })).body;
  assert.equal((await call('POST', '/api/pair/claim', { code: s.code }, auth(token))).status, 200);
  const p = await call('POST', '/api/pair/poll', { code: s.code, pollSecret: s.pollSecret });
  assert.equal(p.body.status, 'paired');
  return p.body.deviceKey;
}

const a = await newFamily('A');
const b = await newFamily('B');
await call('POST', '/api/settings', { settings: { calendars: 'https://calendar.google.com/secret-A', home: '1 A St' } }, auth(a.token));

await test('an invite link lets in only one person', async () => {
  const inv = await call('POST', '/api/invite', {}, auth(a.token));
  const token = inv.body.inviteUrl.split('#join=')[1];
  assert.equal((await call('POST', '/api/join', { invite: token, yourName: 'Kid' })).status, 201);
  const again = await call('POST', '/api/join', { invite: token, yourName: 'Stranger' });
  assert.notEqual(again.status, 201, 'a used invite let a second person join');
});

await test('settings cannot grow past the limit through many small saves', async () => {
  const f = await newFamily('Grow');
  let refused = false;
  for (let i = 0; i < 6 && !refused; i++) {
    const key = 'k' + 'abcdefgh'[i];
    const r = await call('POST', '/api/settings', { settings: { [key]: 'x'.repeat(19000) } }, auth(f.token));
    refused = r.status === 400;
  }
  assert.ok(refused, 'merged settings grew past MAX_SETTINGS_BYTES');
  const me = (await call('GET', '/api/me', null, auth(f.token))).body.family;
  assert.ok(Buffer.byteLength(JSON.stringify(me.settings)) <= 64 * 1024);
});

await test('a new pairing never overwrites a code another TV is waiting on', async () => {
  const inner = memoryStore();
  let occupied = null;
  const wrapped = {
    async get(k) {
      if (k.startsWith('pair/') && !occupied) { occupied = k; await inner.set(k, { pollHash: 'victim', name: 'Victim TV', createdAt: clock, fid: null }); }
      return inner.get(k);
    },
    set: (k, v) => inner.set(k, v), delete: (k) => inner.delete(k)
  };
  const api2 = makeApi(wrapped, { now: () => clock });
  const r = await callWith(api2, 'POST', '/api/pair/start', {});
  assert.equal(r.status, 201);
  assert.notEqual('pair/' + r.body.code, occupied, 'handed out a code already in use');
  assert.equal((await inner.get(occupied)).pollHash, 'victim', 'victim pairing record was overwritten');
});

await test('a removed TV stays removed even if a stale family write lands afterwards', async () => {
  const key = await pairTv(a.token);
  const stale = await store.get(`family/${a.family.id}`);       // e.g. a TV config request mid-flight
  const tvId = stale.devices[0].id;
  assert.equal((await call('POST', '/api/devices/remove', { id: tvId }, auth(a.token))).status, 200);
  await store.set(`family/${a.family.id}`, stale);                 // ...writes its old copy back
  assert.equal((await call('GET', '/api/tv/config', null, dev(key))).status, 401, 'removed TV came back');
});

// ---- checks that already held; kept so they don't regress ----

await test('another family cannot read, rename or remove our TVs, or use our TV key', async () => {
  const key = await pairTv(a.token, 'Den');
  const tvId = (await call('GET', '/api/me', null, auth(a.token))).body.family.tvs.find(t => t.name === 'Den').id;
  assert.equal((await call('POST', '/api/devices/rename', { id: tvId, name: 'pwned' }, auth(b.token))).status, 404);
  assert.equal((await call('POST', '/api/devices/remove', { id: tvId }, auth(b.token))).status, 404);
  const bMe = (await call('GET', '/api/me', null, auth(b.token))).body.family;
  assert.ok(!JSON.stringify(bMe).includes('secret-A'));
  const cfg = (await call('GET', '/api/tv/config', null, dev(key))).body;
  assert.equal(cfg.familyName, 'A');
});

await test('a phone can not claim a code another family already claimed', async () => {
  const s = (await call('POST', '/api/pair/start', {})).body;
  assert.equal((await call('POST', '/api/pair/claim', { code: s.code }, auth(a.token))).status, 200);
  assert.equal((await call('POST', '/api/pair/claim', { code: s.code }, auth(b.token))).status, 409);
  const p = await call('POST', '/api/pair/poll', { code: s.code, pollSecret: s.pollSecret });
  const cfg = (await call('GET', '/api/tv/config', null, dev(p.body.deviceKey))).body;
  assert.equal(cfg.familyName, 'A');
});

await test('knowing the pair code alone never yields a device key', async () => {
  const s = (await call('POST', '/api/pair/start', {})).body;
  await call('POST', '/api/pair/claim', { code: s.code }, auth(a.token));
  for (const ps of ['', 'x', s.code, null, 123, { a: 1 }]) {
    const r = await call('POST', '/api/pair/poll', { code: s.code, pollSecret: ps });
    assert.ok(!r.body.deviceKey, 'got a key with pollSecret ' + JSON.stringify(ps));
  }
});

await test('no key hashes, poll hashes or raw secrets ever reach a phone', async () => {
  const me = JSON.stringify((await call('GET', '/api/me', null, auth(a.token))).body);
  assert.ok(!/keyHash|pollHash|tokenHash/.test(me));
  const all = JSON.stringify([...store._map.entries()]);
  assert.ok(!all.includes(a.token) && !all.includes(a.recoveryCode.replace(/-/g, '')));
});

await test('settings keys cannot pollute prototypes', async () => {
  const s = cleanSettings(JSON.parse('{"__proto__":{"x":1},"constructor":"c","prototype":"p","ok":"y"}'));
  assert.equal(Object.getPrototypeOf(s), Object.prototype);
  assert.equal(s.ok, 'y');
  assert.ok(!Object.prototype.hasOwnProperty.call(s, '__proto__'));
  assert.equal(({}).x, undefined);
  await call('POST', '/api/settings', { settings: JSON.parse('{"__proto__":{"polluted":"yes"}}') }, auth(a.token));
  assert.equal(({}).polluted, undefined);
  assert.equal(cleanSettings([1, 2]), null);
  assert.equal(cleanSettings('str'), null);
  assert.deepEqual(cleanSettings({ a: { nested: 1 }, b: true, c: 5 }), { c: '5' });
});

await test('oversized and odd bodies are refused cleanly', async () => {
  const huge = JSON.stringify({ settings: { a: 'x'.repeat(200000) } });
  assert.equal((await call('POST', '/api/settings', huge, auth(a.token))).status, 400);
  for (const raw of ['null', '"str"', '[]', '7']) {
    const r = await call('POST', '/api/family', raw);
    assert.ok(r.status < 500, 'server error for body ' + raw);
    const j = await call('POST', '/api/join', raw);
    assert.ok(j.status < 500);
    const c = await call('POST', '/api/pair/claim', raw, auth(a.token));
    assert.ok(c.status < 500);
  }
});

await test('malformed auth headers are refused, not crashed', async () => {
  for (const h of ['Bearer', 'Bearer ' + 'a'.repeat(500), 'Basic abc', 'Bearer ../../family/x']) {
    assert.equal((await call('GET', '/api/me', null, { authorization: h })).status, 401);
  }
  assert.equal((await call('GET', '/api/tv/config', null, dev('../family/' + a.family.id))).status, 401);
});

await test('errors are generic and responses are not cacheable or cross-origin readable', async () => {
  const broken = makeApi({ get: async () => { throw new Error('blob creds xyz'); }, set: async () => {}, delete: async () => {} });
  const r = await callWith(broken, 'GET', '/api/me', null, auth(a.token));
  assert.equal(r.status, 500);
  assert.ok(!JSON.stringify(r.body).includes('xyz'));
  const me = await call('GET', '/api/me', null, auth(a.token));
  assert.equal(me.headers.get('cache-control'), 'no-store');
  assert.equal(me.headers.get('access-control-allow-origin'), null);
});

await test('recovery codes have ~60 bits and are not guessable by small changes', async () => {
  assert.equal(a.recoveryCode.replace(/-/g, '').length, 12); // 32^12 = 2^60
  const c = a.recoveryCode;
  const flipped = (c[0] === 'A' ? 'B' : 'A') + c.slice(1);
  assert.equal((await call('POST', '/api/recover', { code: flipped })).status, 401);
});

console.log(`\n${passed} security tests passed`);
