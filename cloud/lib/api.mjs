// FamCast cloud API.
//
// Everything a family has (settings, members, TVs) lives in one JSON document per family.
// Phones sign in with a session token; TVs use a device key. Only hashes of tokens and keys
// are stored, so a copy of the storage can't be used to sign in.
//
// The storage is passed in (see store.mjs), so the same code runs on Netlify and in tests.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const DAY = 86400000;
const PAIR_TTL = 15 * 60000;        // a TV's pairing code is good for 15 minutes
const INVITE_TTL = 7 * DAY;         // invite links last a week
const MAX_SETTINGS_BYTES = 64 * 1024;
const MAX_DEVICES = 10;
const MAX_MEMBERS = 12;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I mix-ups

// ---------- small helpers ----------
export function hash(s) { return createHash('sha256').update(String(s)).digest('hex'); }
function secret(bytes = 32) { return randomBytes(bytes).toString('base64url'); }
function id() { return randomBytes(9).toString('base64url'); }
function code(n) {
  const b = randomBytes(n);
  let s = '';
  for (let i = 0; i < n; i++) s += CODE_ALPHABET[b[i] % CODE_ALPHABET.length];
  return s;
}
function sameHash(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
function cleanText(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max); }
function json(status, body, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, headers || {})
  });
}
const bad = (msg, status = 400) => json(status, { error: msg });

// Settings are the same simple shape the TVs already use: short lowercase names, text values.
export function cleanSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (!/^[a-z]{1,20}$/.test(k)) continue;
    if (v != null && typeof v !== 'string' && typeof v !== 'number') continue;
    out[k] = String(v == null ? '' : v).slice(0, 20000);
  }
  return Buffer.byteLength(JSON.stringify(out)) <= MAX_SETTINGS_BYTES ? out : null;
}

// What a phone is allowed to see about its family. Never includes key hashes.
function publicFamily(f, memberId) {
  return {
    id: f.id,
    name: f.name,
    you: memberId,
    members: f.members.map(m => ({ id: m.id, name: m.name, role: m.role })),
    tvs: f.devices.map(d => ({ id: d.id, name: d.name, addedAt: d.addedAt, lastSeen: d.lastSeen || null })),
    settings: f.settings || {},
    updatedAt: f.updatedAt
  };
}

// ---------- the router ----------
export function makeApi(store, opts = {}) {
  const now = opts.now || (() => Date.now());
  const origin = opts.origin || 'https://famcast.app';

  const getFamily = (fid) => store.get(`family/${fid}`);
  const putFamily = (f) => { f.updatedAt = now(); return store.set(`family/${f.id}`, f); };

  async function newSession(fid, memberId) {
    const token = secret();
    await store.set(`session/${hash(token)}`, { fid, memberId, createdAt: now() });
    return token;
  }

  // Phone sign-in: "Authorization: Bearer <token>"
  async function phone(req) {
    const m = /^Bearer\s+([A-Za-z0-9_-]{20,100})$/.exec(req.headers.get('authorization') || '');
    if (!m) return null;
    const s = await store.get(`session/${hash(m[1])}`);
    if (!s) return null;
    const f = await getFamily(s.fid);
    if (!f || !f.members.some(x => x.id === s.memberId)) return null;
    return { family: f, memberId: s.memberId, tokenHash: hash(m[1]) };
  }

  // TV sign-in: "X-FamCast-Device: <key>"
  async function device(req) {
    const key = req.headers.get('x-famcast-device') || '';
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(key)) return null;
    const d = await store.get(`device/${hash(key)}`);
    if (!d) return null;
    const f = await getFamily(d.fid);
    if (!f) return null;
    const dev = f.devices.find(x => x.id === d.deviceId);
    if (!dev) return null;
    return { family: f, device: dev };
  }

  async function body(req) {
    try {
      const text = await req.text();
      if (text.length > MAX_SETTINGS_BYTES * 2) return null;
      return text ? JSON.parse(text) : {};
    } catch (e) { return null; }
  }

  const routes = {
    // Start a new family. Returns a phone session and a one-time recovery code.
    'POST /api/family': async (req) => {
      const b = await body(req);
      if (!b) return bad('Bad request');
      const familyName = cleanText(b.familyName, 60) || 'Our family';
      const yourName = cleanText(b.yourName, 40) || 'Me';
      const fid = id(), memberId = id(), recovery = code(4) + '-' + code(4) + '-' + code(4);
      const f = {
        id: fid, name: familyName, createdAt: now(),
        members: [{ id: memberId, name: yourName, role: 'owner' }],
        devices: [], settings: {}
      };
      await putFamily(f);
      await store.set(`recovery/${hash(recovery.replace(/-/g, ''))}`, { fid, memberId });
      const token = await newSession(fid, memberId);
      return json(201, { token, recoveryCode: recovery, family: publicFamily(f, memberId) });
    },

    'GET /api/me': async (req) => {
      const p = await phone(req);
      if (!p) return bad('Please sign in', 401);
      return json(200, { family: publicFamily(p.family, p.memberId) });
    },

    // Save settings from a phone. Every TV picks them up within a minute.
    'POST /api/settings': async (req) => {
      const p = await phone(req);
      if (!p) return bad('Please sign in', 401);
      const b = await body(req);
      const s = b && cleanSettings(b.settings);
      if (!s) return bad('Those settings are too big or not valid');
      const merged = Object.assign({}, p.family.settings, s);
      // Check the merged result too, or many small saves with new names grow the family without limit.
      if (Buffer.byteLength(JSON.stringify(merged)) > MAX_SETTINGS_BYTES) return bad('Those settings are too big or not valid');
      p.family.settings = merged;
      await putFamily(p.family);
      return json(200, { family: publicFamily(p.family, p.memberId) });
    },

    'POST /api/family/rename': async (req) => {
      const p = await phone(req);
      if (!p) return bad('Please sign in', 401);
      const b = await body(req);
      const name = b && cleanText(b.name, 60);
      if (!name) return bad('Please enter a name');
      p.family.name = name;
      await putFamily(p.family);
      return json(200, { family: publicFamily(p.family, p.memberId) });
    },

    // Invite another family member: a link that works for 7 days.
    'POST /api/invite': async (req) => {
      const p = await phone(req);
      if (!p) return bad('Please sign in', 401);
      const token = secret(18);
      await store.set(`invite/${hash(token)}`, { fid: p.family.id, by: p.memberId, expires: now() + INVITE_TTL });
      return json(200, { inviteUrl: `${origin}/#join=${token}`, expires: now() + INVITE_TTL });
    },

    'POST /api/join': async (req) => {
      const b = await body(req);
      if (!b || typeof b.invite !== 'string' || !/^[A-Za-z0-9_-]{10,60}$/.test(b.invite)) return bad('That invite link isn’t valid');
      const inv = await store.get(`invite/${hash(b.invite)}`);
      if (!inv || inv.expires < now()) return bad('That invite link has expired. Ask for a new one.', 410);
      const f = await getFamily(inv.fid);
      if (!f) return bad('That family no longer exists', 410);
      if (f.members.length >= MAX_MEMBERS) return bad('This family is full');
      const memberId = id();
      f.members.push({ id: memberId, name: cleanText(b.yourName, 40) || 'Family member', role: 'member' });
      await putFamily(f);
      await store.delete(`invite/${hash(b.invite)}`); // each invite link lets in one person
      const token = await newSession(f.id, memberId);
      return json(201, { token, family: publicFamily(f, memberId) });
    },

    // Sign back in with the recovery code shown when the family was created.
    'POST /api/recover': async (req) => {
      const b = await body(req);
      const c = b && String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!c || c.length !== 12) return bad('That code isn’t right');
      const r = await store.get(`recovery/${hash(c)}`);
      if (!r) return bad('That code isn’t right', 401);
      const f = await getFamily(r.fid);
      if (!f || !f.members.some(m => m.id === r.memberId)) return bad('That code isn’t right', 401);
      const token = await newSession(r.fid, r.memberId);
      return json(200, { token, family: publicFamily(f, r.memberId) });
    },

    'POST /api/signout': async (req) => {
      const p = await phone(req);
      if (p) await store.delete(`session/${p.tokenHash}`);
      return json(200, { ok: true });
    },

    // ----- TV pairing, like Netflix: the TV shows a code, a signed-in phone enters it -----
    'POST /api/pair/start': async (req) => {
      const b = (await body(req)) || {};
      let c = code(6);
      // Never overwrite a code another TV is still using (that would hand its pairing to this caller).
      for (let i = 0; i < 5 && await store.get(`pair/${c}`); i++) c = code(6);
      if (await store.get(`pair/${c}`)) return bad('Please try again', 503);
      const poll = secret(24);
      await store.set(`pair/${c}`, { pollHash: hash(poll), name: cleanText(b.deviceName, 40) || 'TV', createdAt: now(), fid: null });
      return json(201, { code: c, pollSecret: poll, expiresIn: PAIR_TTL / 1000 });
    },

    'POST /api/pair/claim': async (req) => {
      const p = await phone(req);
      if (!p) return bad('Please sign in', 401);
      const b = await body(req);
      const c = b && String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!c || c.length !== 6) return bad('Enter the 6-letter code shown on the TV');
      const pr = await store.get(`pair/${c}`);
      if (!pr || now() - pr.createdAt > PAIR_TTL) return bad('That code has expired or isn’t right. Check the TV for a new one.', 404);
      if (pr.fid && pr.fid !== p.family.id) return bad('That TV is already being added to another family', 409);
      if (p.family.devices.length >= MAX_DEVICES) return bad('You’ve reached the TV limit for now');
      pr.fid = p.family.id;
      if (b.name) pr.name = cleanText(b.name, 40) || pr.name;
      await store.set(`pair/${c}`, pr);
      return json(200, { ok: true, name: pr.name });
    },

    // The TV checks every few seconds; once a phone has claimed the code it gets its device key (once).
    'POST /api/pair/poll': async (req) => {
      const b = await body(req);
      const c = b && String(b.code || '').toUpperCase();
      if (!c || !/^[A-Z0-9]{6}$/.test(c) || typeof b.pollSecret !== 'string') return bad('Bad request');
      const pr = await store.get(`pair/${c}`);
      if (!pr || !sameHash(pr.pollHash, hash(b.pollSecret))) return bad('Not found', 404);
      if (now() - pr.createdAt > PAIR_TTL) { await store.delete(`pair/${c}`); return json(410, { status: 'expired' }); }
      if (!pr.fid) return json(200, { status: 'waiting' });
      const f = await getFamily(pr.fid);
      if (!f) return bad('Not found', 404);
      const deviceId = id(), key = secret();
      f.devices.push({ id: deviceId, name: pr.name, addedAt: now(), lastSeen: now(), keyHash: hash(key) });
      await putFamily(f);
      await store.set(`device/${hash(key)}`, { fid: f.id, deviceId });
      await store.delete(`pair/${c}`);
      return json(200, { status: 'paired', deviceKey: key, familyName: f.name });
    },

    'POST /api/devices/remove': async (req) => {
      const p = await phone(req);
      if (!p) return bad('Please sign in', 401);
      const b = await body(req);
      const gone = p.family.devices.filter(d => d.id === (b && b.id));
      if (!gone.length) return bad('That TV isn’t in your family', 404);
      p.family.devices = p.family.devices.filter(d => d.id !== b.id);
      await putFamily(p.family);
      // Delete the key record too, so a stale family write (e.g. a TV's lastSeen update racing
      // this removal) can't bring the TV back.
      for (const d of gone) if (d.keyHash) await store.delete(`device/${d.keyHash}`);
      return json(200, { family: publicFamily(p.family, p.memberId) });
    },

    'POST /api/devices/rename': async (req) => {
      const p = await phone(req);
      if (!p) return bad('Please sign in', 401);
      const b = await body(req);
      const d = p.family.devices.find(x => x.id === (b && b.id));
      if (!d) return bad('That TV isn’t in your family', 404);
      d.name = cleanText(b.name, 40) || d.name;
      await putFamily(p.family);
      return json(200, { family: publicFamily(p.family, p.memberId) });
    },

    // ----- what the TVs call -----
    'GET /api/tv/config': async (req) => {
      const d = await device(req);
      if (!d) return bad('This TV isn’t paired', 401);
      // Note when the TV last checked in, at most every 10 minutes.
      if (!d.device.lastSeen || now() - d.device.lastSeen > 10 * 60000) {
        d.device.lastSeen = now();
        await store.set(`family/${d.family.id}`, d.family);
      }
      return json(200, { familyName: d.family.name, settings: d.family.settings || {}, updatedAt: d.family.updatedAt || 0 });
    },

    // A TV moving to the cloud shares the settings it already has, if the family has none yet.
    'POST /api/tv/import': async (req) => {
      const d = await device(req);
      if (!d) return bad('This TV isn’t paired', 401);
      const b = await body(req);
      const s = b && cleanSettings(b.settings);
      if (!s) return bad('Those settings aren’t valid');
      if (Object.keys(d.family.settings || {}).length) return json(200, { imported: false });
      d.family.settings = s;
      await putFamily(d.family);
      return json(200, { imported: true });
    }
  };

  return async function handle(req) {
    const url = new URL(req.url);
    const key = `${req.method} ${url.pathname.replace(/\/+$/, '')}`;
    const h = routes[key];
    if (!h) return bad('Not found', 404);
    try { return await h(req); }
    catch (e) { console.error(key, e); return bad('Something went wrong on our end. Please try again.', 500); }
  };
}
