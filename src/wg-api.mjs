import { setTimeout as delay } from 'node:timers/promises';
import { encyclopedia, parseShipStats, STATS_FIELDS, WgError } from './wg-data.mjs';

export { normalizeShip, WgError } from './wg-data.mjs';
export const HIDDEN_STATS = '该玩家隐藏了公开战绩，请让 TA 使用 WG 官方登录方式同步精确港口';
export const NEED_REAUTH = '授权已过期，请重新点击 WG 登录刷新';

export function parseAuthCallback(params) {
  if (params.get('status') !== 'ok') throw new WgError('WG 登录已取消或未完成', 400);
  const accountId = params.get('account_id') ?? '';
  const accessToken = params.get('access_token') ?? '';
  const tokenExpiresAt = Number(params.get('expires_at'));
  if (!/^\d{1,15}$/.test(accountId) || !/^[\w.-]{16,512}$/.test(accessToken) ||
      !Number.isSafeInteger(tokenExpiresAt) || tokenExpiresAt <= Date.now() / 1000) {
    throw new WgError('WG 登录回调无效，请重新授权', 400);
  }
  return { accountId, accessToken, tokenExpiresAt };
}

export function createWgClient({ wgBaseUrl, wgAuthBaseUrl = 'https://api.worldoftanks.asia', appId }, fetchImpl = fetch) {
  function endpoint(path, query, baseUrl = wgBaseUrl) {
    if (!appId) throw new WgError('请在 .env 中配置 WG_APP_ID 后重启服务', 503);
    const url = new URL(path, baseUrl);
    url.search = new URLSearchParams({ application_id: appId, ...query });
    return url;
  }

  async function get(path, query, retries = 1) {
    const url = endpoint(path, query);
    for (let attempt = 0; ; attempt++) {
      try {
        const reply = await fetchImpl(url, {
          signal: AbortSignal.timeout(7000), redirect: 'error',
          headers: { Accept: 'application/json' },
        });
        if (!reply.ok) throw new WgError(`WG 接口暂时不可用（HTTP ${reply.status}）`, 502, reply.status === 429 || reply.status >= 500);
        const payload = await reply.json();
        if (payload.status === 'ok') return payload;
        const code = String(payload.error?.message ?? '');
        if (/ACCESS_TOKEN|AUTH_EXPIRED/i.test(code)) throw new WgError(NEED_REAUTH, 401, false, true);
        if (/APPLICATION_ID|IP_ADDRESS/i.test(code)) throw new WgError('WG 拒绝了应用配置，请检查 WG_APP_ID 及应用访问限制', 502);
        throw new WgError('WG 未能完成此请求，请检查输入或稍后重试', 502,
          /LIMIT|OVERLOAD|SOURCE_NOT_AVAILABLE/i.test(code) || Number(payload.error?.code) >= 500);
      } catch (error) {
        const failure = error instanceof WgError ? error : new WgError('连接 WG 超时或网络不可用，请检查代理后重试', 502, true);
        if (!failure.retry || attempt >= retries) throw failure;
        await delay(350 * 2 ** attempt);
      }
    }
  }

  async function searchPlayers(query) {
    const reply = await get('/wows/account/list/', { search: query, limit: 8 });
    return (reply.data ?? []).map(row => ({ accountId: String(row.account_id), nickname: row.nickname }));
  }

  async function shipStats(accountId, accessToken) {
    const reply = await get('/wows/ships/stats/', {
      account_id: accountId, extra: 'pve', fields: STATS_FIELDS, ...(accessToken && { access_token: accessToken }),
    });
    return parseShipStats(reply, accountId, HIDDEN_STATS);
  }

  async function exactPort(accountId, accessToken) {
    const [reply, stats] = await Promise.all([
      get('/wows/account/info/', {
        account_id: accountId, access_token: accessToken, extra: 'private.port', fields: 'nickname,private.port',
      }),
      shipStats(accountId, accessToken).catch(() => null),
    ]);
    const row = reply.data?.[accountId];
    if (!Array.isArray(row?.private?.port) || !row.nickname) throw new WgError('WG 未返回精确港口，请重新点击 WG 登录刷新', 401, false, true);
    return {
      nickname: row.nickname,
      portShipIds: [...new Set(row.private.port.filter(id => Number.isSafeInteger(id) && id > 0))],
      ...(stats && { shipBattles: stats.shipBattles, shipStats: stats.shipStats }),
    };
  }

  return {
    encyclopedia: () => encyclopedia(get), searchPlayers, shipStats, exactPort,
    loginUrl: callback => endpoint('/wot/auth/login/', { redirect_uri: callback, display: 'page', language: 'zh-cn' }, wgAuthBaseUrl),
  };
}
