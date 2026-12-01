import { cachedWg, fetchPlayers, json } from '../_wg.js';

export function onRequestGet(context) {
  const q = new URL(context.request.url).searchParams.get('q') ?? '';
  if (!/^[a-z\d_-]{3,24}$/i.test(q)) {
    return json({ ok: false, message: '请输入 3–24 个字符的亚服昵称（字母、数字、下划线或连字符）' }, 400);
  }
  return cachedWg(context, '/api/wg/search-player', { q: q.toLowerCase() }, 60,
    async env => ({ players: await fetchPlayers(env, q) }));
}
