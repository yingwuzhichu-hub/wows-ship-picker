import { WgError } from '../../src/wg-data.mjs';
import { cachedWg, fetchEncyclopedia } from './_wg.js';

export function onRequestGet(context) {
  const refresh = new URL(context.request.url).searchParams.get('refresh') === '1';
  return cachedWg(context, '/api/encyclopedia', {}, 86400, async env => {
    const ships = await fetchEncyclopedia(env);
    if (!ships.length) throw new WgError('WG 百科暂无可用舰船');
    return { shipCount: ships.length, updatedAt: new Date().toISOString(), refreshing: false, error: null, ships };
  }, refresh);
}
