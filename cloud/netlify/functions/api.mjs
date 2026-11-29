// Netlify entry point for the FamCast API. All the logic is in lib/api.mjs.
import { makeApi } from '../../lib/api.mjs';
import { netlifyStore } from '../../lib/store.mjs';

let handler = null;

export default async (req) => {
  if (!handler) {
    const origin = process.env.URL || new URL(req.url).origin;
    handler = makeApi(await netlifyStore(), { origin });
  }
  return handler(req);
};

export const config = { path: '/api/*' };
