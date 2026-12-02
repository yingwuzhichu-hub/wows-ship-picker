import { classifyShip, TIERS } from './picker-engine.mjs';

const SHIP_FIELDS = 'ship_id,name,tier,type,nation,is_premium,is_special,images';
export const STATS_FIELDS = 'ship_id,pvp.battles,pvp.wins,pvp.damage_dealt,pvp.frags,pvp.survived_battles,pve.battles';

export class WgError extends Error {
  constructor(message, status = 502, retry = false, needReauth = false) {
    super(message);
    this.status = status;
    this.retry = retry;
    this.needReauth = needReauth;
  }
}

export async function fetchShipImage(targetUrl, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  let response;
  try {
    response = await fetchImpl(targetUrl.href, {
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'image/*' },
    });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok || !response.body || !/^image\//i.test(response.headers.get('Content-Type') ?? '')) {
    await response.body?.cancel().catch(() => {});
    throw new WgError('WG 未返回有效的舰船图片');
  }
  return response;
}

export function normalizeShip(row) {
  const name = row.name ?? String(row.ship_id);
  return {
    shipId: row.ship_id, name, tier: row.tier, type: row.type, nation: row.nation,
    category: classifyShip(row),
    isEventOrTest: /^(?:\[.*\]|［.*］)$/u.test(name.trim()) || /租借|测试|試驗|试验|\b(?:test|rental)\b/iu.test(name),
    images: row.images ?? {},
  };
}

export async function encyclopedia(get) {
  const page = number => get('/wows/encyclopedia/ships/', {
    language: 'zh-cn', limit: 100, page_no: number, fields: SHIP_FIELDS,
  }, 2);
  const first = await page(1);
  const total = first.meta?.page_total;
  if (!Number.isInteger(total) || total < 1 || total > 100) throw new WgError('WG 百科分页信息无效');
  const pages = [first];
  let next = 2;
  let failure;
  await Promise.all(Array.from({ length: Math.min(4, total - 1) }, async () => {
    while (!failure && next <= total) {
      const number = next++;
      try {
        pages[number - 1] = await page(number);
      } catch (error) {
        failure = error;
      }
    }
  }));
  if (failure) throw failure;
  if (pages.some(result => !result.data || Object.keys(result.data).length === 0)) throw new WgError('WG 返回了不完整的百科数据');
  const ships = pages.flatMap(result => Object.values(result.data))
    .filter(row => Number.isSafeInteger(row?.ship_id) && TIERS.includes(row.tier)).map(normalizeShip);
  return [...new Map(ships.map(ship => [ship.shipId, ship])).values()];
}

export function parseShipStats(reply, accountId, hiddenMessage) {
  const rows = reply.data?.[accountId];
  const hidden = reply.meta?.hidden;
  if (rows === null || (Array.isArray(hidden) && hidden.map(String).includes(String(accountId)))) throw new WgError(hiddenMessage, 422);
  if (!Array.isArray(rows)) throw new WgError('未能读取该玩家的公开战绩，请核对亚服账号', 422);
  const valid = rows.filter(row => Number.isSafeInteger(row?.ship_id) && row.ship_id > 0);
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return {
    portShipIds: [...new Set(valid.map(row => row.ship_id))],
    shipBattles: Object.fromEntries(valid.map(row => [row.ship_id, (row.pvp?.battles ?? 0) + (row.pve?.battles ?? 0)])),
    shipStats: Object.fromEntries(valid.map(({ ship_id, pvp }) => [ship_id, {
      pvpBattles: count(pvp?.battles), wins: count(pvp?.wins), damage: count(pvp?.damage_dealt),
      frags: count(pvp?.frags), survived: count(pvp?.survived_battles),
    }])),
  };
}
