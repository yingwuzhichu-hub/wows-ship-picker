import { parseShipImageUrl } from '../../public/ship-image.mjs';
import { fetchShipImage } from '../../src/wg-data.mjs';
import { errorResponse, json } from './_wg.js';

export async function onRequestGet(context) {
  const key = new URL(context.request.url);
  const target = parseShipImageUrl(key.searchParams.get('u'));
  if (!target) return json({ ok: false, message: '舰船图片地址无效' }, 400);

  key.search = new URLSearchParams({ u: target.href });
  const cache = globalThis.caches?.default;
  try {
    const hit = await cache?.match(key.href).catch(() => undefined);
    if (hit) return hit;

    const upstream = await fetchShipImage(target);
    const response = new Response(upstream.body, { headers: {
      'Content-Type': upstream.headers.get('Content-Type'),
      'Cache-Control': 'public, max-age=2592000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
    } });
    if (cache) {
      const copy = response.clone();
      context.waitUntil(Promise.resolve().then(() => cache.put(key.href, copy)).catch(() => {}));
    }
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
