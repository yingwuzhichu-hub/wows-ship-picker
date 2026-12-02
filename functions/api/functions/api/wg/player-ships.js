import { cachedWg, fetchPlayerShips, json } from '../_wg.js';

export function onRequestGet(context) {
  const { searchParams } = new URL(context.request.url);
  const accountId = searchParams.get('accountId') ?? '';
  if (!/^\d{1,15}$/.test(accountId)) return json({ ok: false, message: '玩家 ID 无效' }, 400);
  return cachedWg(context, '/api/wg/player-ships', { accountId, v: '2' }, 300,
    env => fetchPlayerShips(env, accountId), searchParams.get('refresh') === '1');
}
