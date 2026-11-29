// Tests for the FamCast API, run with: node test/run.mjs
import assert from 'node:assert/strict';
import { makeApi } from '../lib/api.mjs';
import { memoryStore } from '../lib/store.mjs';

let clock = 1_800_000_000_000;
const store = memoryStore();
const api = makeApi(store, { now: () => clock, origin: 'https://famcast.test' });

async function call(method, path, body, headers = {}) {
  const res = await api(new Request('https://famcast.test' + path, {
    method,
    headers: Object.assign({ 'content-type': 'application/json' }, headers),
    body: body == null ? undefined : JSON.stringify(body)
  }));
  return { status: res.status, body: await res.json() };
}
const auth = (t) => ({ authorization: 'Bearer ' + t });
const dev = (k) => ({ 'x-famcast-device': k });

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('  ok  ' + name); }

await test('create a family', async () => {
  const r = await call('POST', '/api/family', { familyName: 'The Longorias', yourName: 'Val' });
  assert.equal(r.status, 201);
  assert.match(r.body.recoveryCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(r.body.family.name, 'The Longorias');
  globalThis.val = r.body;
});

await test('nothing secret is stored in plain form', async () => {
  const all = JSON.stringify([...store._map.entries()]);
  assert.ok(!all.includes(val.token), 'session token stored in plain form');
  assert.ok(!all.includes(val.recoveryCode.replace(/-/g, '')), 'recovery code stored in plain form');
});

await test('see my family; wrong or missing token is refused', async () => {
  assert.equal((await call('GET', '/api/me', null, auth(val.token))).body.family.members[0].name, 'Val');
  assert.equal((await call('GET', '/api/me')).status, 401);
  assert.equal((await call('GET', '/api/me', null, auth('x'.repeat(43)))).status, 401);
});

await test('save settings; bad keys dropped, oversize refused', async () => {
  const r = await call('POST', '/api/settings', { settings: { calendars: 'https://cal', place: 'Castaic', 'Bad-Key': 'x', __proto__x: 1 } }, auth(val.token));
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body.family.settings).sort(), ['calendars', 'place']);
  const big = await call('POST', '/api/settings', { settings: { notes: 'x'.repeat(19999), more: 'y'.repeat(19999), extra: 'z'.repeat(19999), last: 'w'.repeat(19999) } }, auth(val.token));
  assert.equal(big.status, 400);
});

await test('invite a family member who joins', async () => {
  const inv = await call('POST', '/api/invite', {}, auth(val.token));
  const token = inv.body.inviteUrl.split('#join=')[1];
  const j = await call('POST', '/api/join', { invite: token, yourName: 'Jamie' });
  assert.equal(j.status, 201);
  assert.equal(j.body.family.members.length, 2);
  globalThis.jamie = j.body;
});

await test('expired invites are refused', async () => {
  const inv = await call('POST', '/api/invite', {}, auth(val.token));
  const token = inv.body.inviteUrl.split('#join=')[1];
  clock += 8 * 86400000;
  assert.equal((await call('POST', '/api/join', { invite: token })).status, 410);
});

await test('recover with the recovery code (any spacing or case)', async () => {
  const r = await call('POST', '/api/recover', { code: val.recoveryCode.toLowerCase().replace(/-/g, ' ') });
  assert.equal(r.status, 200);
  assert.equal(r.body.family.you, val.family.you);
  assert.equal((await call('POST', '/api/recover', { code: 'AAAA-AAAA-AAAA' })).status, 401);
});

await test('pair a TV: start, wait, claim from phone, get key once', async () => {
  const s = await call('POST', '/api/pair/start', { deviceName: 'Sharp' });
  assert.equal(s.status, 201);
  assert.equal((await call('POST', '/api/pair/poll', { code: s.body.code, pollSecret: s.body.pollSecret })).body.status, 'waiting');
  // someone who only saw the code on screen can't get the key
  assert.equal((await call('POST', '/api/pair/poll', { code: s.body.code, pollSecret: 'guess'.repeat(6) })).status, 404);
  const c = await call('POST', '/api/pair/claim', { code: s.body.code.toLowerCase() }, auth(val.token));
  assert.equal(c.status, 200);
  const p = await call('POST', '/api/pair/poll', { code: s.body.code, pollSecret: s.body.pollSecret });
  assert.equal(p.body.status, 'paired');
  assert.equal((await call('POST', '/api/pair/poll', { code: s.body.code, pollSecret: s.body.pollSecret })).status, 404);
  globalThis.tvKey = p.body.deviceKey;
});

await test('TV reads settings with its key; others cannot', async () => {
  const r = await call('GET', '/api/tv/config', null, dev(tvKey));
  assert.equal(r.status, 200);
  assert.equal(r.body.settings.place, 'Castaic');
  assert.equal((await call('GET', '/api/tv/config', null, dev('z'.repeat(43)))).status, 401);
  assert.equal((await call('GET', '/api/tv/config')).status, 401);
});

await test('a phone change reaches the TV', async () => {
  await call('POST', '/api/settings', { settings: { place: 'Valencia' } }, auth(jamie.token));
  assert.equal((await call('GET', '/api/tv/config', null, dev(tvKey))).body.settings.place, 'Valencia');
});

await test('import only fills an empty family', async () => {
  assert.equal((await call('POST', '/api/tv/import', { settings: { place: 'Nope' } }, dev(tvKey))).body.imported, false);
});

await test('pairing codes expire', async () => {
  const s = await call('POST', '/api/pair/start', {});
  clock += 16 * 60000;
  assert.equal((await call('POST', '/api/pair/claim', { code: s.body.code }, auth(val.token))).status, 404);
});

await test('another family cannot see or remove our TV', async () => {
  const other = (await call('POST', '/api/family', { familyName: 'Neighbors' })).body;
  const me = await call('GET', '/api/me', null, auth(other.token));
  assert.equal(me.body.family.tvs.length, 0);
  const tvId = (await call('GET', '/api/me', null, auth(val.token))).body.family.tvs[0].id;
  assert.equal((await call('POST', '/api/devices/remove', { id: tvId }, auth(other.token))).status, 404);
});

await test('removing a TV signs it out', async () => {
  const tvId = (await call('GET', '/api/me', null, auth(val.token))).body.family.tvs[0].id;
  assert.equal((await call('POST', '/api/devices/remove', { id: tvId }, auth(val.token))).status, 200);
  assert.equal((await call('GET', '/api/tv/config', null, dev(tvKey))).status, 401);
});

await test('sign out ends the session', async () => {
  await call('POST', '/api/signout', null, auth(jamie.token));
  assert.equal((await call('GET', '/api/me', null, auth(jamie.token))).status, 401);
});

await test('unknown paths and broken JSON are handled', async () => {
  assert.equal((await call('GET', '/api/nope')).status, 404);
  const res = await api(new Request('https://famcast.test/api/family', { method: 'POST', body: '{oops' }));
  assert.equal(res.status, 400);
});

console.log(`\n${passed} tests passed`);
