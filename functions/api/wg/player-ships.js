import { cachedWg, fetchPlayerShips, json } from '../_wg.js';

export function onRequestGet(context) {
  const accountId = new URL(context.request.url).searchParams.get('accountId') ?? '';
  if (!/^\d{1,15}$/.test(accountId)) return json({ ok: false, message: '玩家 ID 无效' }, 400);
  return cachedWg(context, '/api/wg/player-ships', { accountId }, 300, env => fetchPlayerShips(env, accountId));
}
