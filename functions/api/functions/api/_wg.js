import { encyclopedia, parseShipStats, STATS_FIELDS, WgError } from '../../src/wg-data.mjs';

const SUFFIXES = { asia: 'asia', eu: 'eu', na: 'com' };
const MISSING_APP_ID = '请在 Cloudflare Pages 环境变量中配置 WG_APP_ID';
const HIDDEN_STATS = '该玩家在 WG 官网隐藏了公开战绩，无法通过昵称直接读取船池';

export function realmFor(env) {
  const realm = (env.WG_REALM || 'asia').toLowerCase();
  if (!Object.hasOwn(SUFFIXES, realm)) throw new WgError('WG_REALM 必须为 asia、eu 或 na', 503);
  return realm;
}

export function json(data, status = 200, cacheControl = 'no-store') {
  return Response.json(data, { status, headers: {
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  } });
}

export function errorResponse(error) {
  if (error instanceof WgError) return json({ ok: false, message: error.message }, error.status);
  return json({ ok: false, message: '连接 WG 失败或返回数据无效，请稍后重试' }, 502);
}

async function wgGet(env, path, query) {
  const appId = env.WG_APP_ID?.trim();
  if (!appId) throw new WgError(MISSING_APP_ID, 503);
  const url = new URL(path, `https://api.worldofwarships.${SUFFIXES[realmFor(env)]}`);
  url.search = new URLSearchParams({ application_id: appId, ...query });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let response;
  try {
    response = await fetch(url.toString(), {
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) throw new WgError(`WG 接口暂时不可用（HTTP ${response.status}）`);
  const payload = await response.json();
  if (payload.status !== 'ok') {
    if (/APPLICATION_ID|IP_ADDRESS/i.test(payload.error?.message ?? '')) {
      throw new WgError('WG 拒绝了应用配置，请检查 WG_APP_ID 及应用访问限制');
    }
    throw new WgError('WG 未能完成此请求，请检查输入或稍后重试');
  }
  return payload;
}

export function fetchEncyclopedia(env) {
  return encyclopedia((path, query) => wgGet(env, path, query));
}

export async function fetchPlayers(env, query) {
  const reply = await wgGet(env, '/wows/account/list/', { search: query, limit: 8 });
  return (reply.data ?? []).map(row => ({ accountId: String(row.account_id), nickname: row.nickname }));
}

export async function fetchPlayerShips(env, id) {
  const reply = await wgGet(env, '/wows/ships/stats/', { account_id: id, extra: 'pve', fields: STATS_FIELDS });
  return parseShipStats(reply, id, HIDDEN_STATS);
}

export async function cachedWg(context, path, params, seconds, load, refresh = false) {
  const { env, request } = context;
  try {
    if (!env.WG_APP_ID) throw new WgError(MISSING_APP_ID, 503);
    const key = new URL(path, request.url);
    key.search = new URLSearchParams({ ...params, realm: realmFor(env) });
    const cache = globalThis.caches?.default;
    if (cache && !refresh) {
      const hit = await cache.match(key.href).catch(() => undefined);
      if (hit) return hit;
    }
    const response = json({ ok: true, ...await load(env) }, 200, `public, max-age=${seconds}`);
    if (cache) {
      const copy = response.clone();
      context.waitUntil(Promise.resolve().then(() => cache.put(key.href, copy)).catch(() => {}));
    }
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
