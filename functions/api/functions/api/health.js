import { errorResponse, json, realmFor } from './_wg.js';

export function onRequestGet({ env }) {
  try {
    return json({ ok: true, mode: 'cloudflare', realm: realmFor(env), hasAppId: Boolean(env.WG_APP_ID) });
  } catch (error) {
    return errorResponse(error);
  }
}
