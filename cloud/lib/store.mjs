// Where FamCast keeps its data. On Netlify this is Netlify Blobs (one JSON document per key,
// strong consistency so a change shows up on the next read). In tests it's a plain in-memory map.
// Keeping storage behind these four calls is what lets FamCast move to Postgres or another host later.

export function memoryStore() {
  const m = new Map();
  return {
    async get(k) { return m.has(k) ? JSON.parse(m.get(k)) : null; },
    async set(k, v) { m.set(k, JSON.stringify(v)); },
    async delete(k) { m.delete(k); },
    _map: m
  };
}

export async function netlifyStore() {
  const { getStore } = await import('@netlify/blobs');
  const s = getStore({ name: 'famcast', consistency: 'strong', region: 'us-east-2' });
  return {
    async get(k) { return s.get(k, { type: 'json', consistency: 'strong' }); },
    async set(k, v) { await s.setJSON(k, v); },
    async delete(k) { await s.delete(k); }
  };
}
