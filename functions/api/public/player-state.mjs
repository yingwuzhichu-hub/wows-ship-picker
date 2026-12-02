import { MIXED_TIER, preferencesFor, shipIdsFor, TIERS } from './picker-engine.mjs';

export const DEMO_IDS = ['demo-xiaoying', 'demo-liuzong'];

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function assert(condition, message, status = 400) {
  if (!condition) throw new HttpError(status, message);
}

export function accountId(value) {
  const id = String(value ?? '');
  assert(/^\d{1,15}$/.test(id) || DEMO_IDS.includes(id), '玩家 ID 无效');
  return id;
}

export function shipId(value) {
  const id = Number(value);
  assert((typeof value === 'number' || typeof value === 'string') && Number.isSafeInteger(id) && id > 0, '舰船 ID 无效');
  return id;
}

export function object(value) {
  assert(value && typeof value === 'object' && !Array.isArray(value), '请求数据格式无效');
  return value;
}

export function filtersFor(value = {}) {
  object(value);
  const filters = {};
  for (const key of ['tiers', 'types', 'nations', 'categories']) {
    if (value[key] == null) continue;
    assert(Array.isArray(value[key]) && value[key].length <= 100, '筛选条件无效');
    assert(value[key].every(item => key === 'tiers' ? TIERS.includes(item) : typeof item === 'string'), '筛选条件无效');
    filters[key] = value[key];
  }
  if (typeof value.excludeEventShips === 'boolean') filters.excludeEventShips = value.excludeEventShips;
  return filters;
}

export function newPlayer(accountId, fields) {
  return {
    accountId, portShipIds: [], shipBattles: {}, shipStats: {}, manualAddIds: [],
    blacklistIds: [], soldShipIds: [], drawCounts: {}, roundCounter: 0,
    ...fields,
  };
}

export function publicPlayer({ accessToken, tokenExpiresAt, ...player }) {
  return {
    ...player, tokenExpiresAt: tokenExpiresAt ?? null,
    hasValidToken: Boolean(accessToken && tokenExpiresAt > Date.now() / 1000),
  };
}

export function rebuildCounts(player, history) {
  player.drawCounts = {};
  player.roundCounter = 0;
  for (const entry of history) {
    if (entry.accountId !== player.accountId) continue;
    const count = player.drawCounts[entry.shipId] ?? { recentCount: 0, lastRound: 0 };
    count.recentCount++;
    count.lastRound = Math.max(count.lastRound, entry.round);
    player.drawCounts[entry.shipId] = count;
    player.roundCounter = Math.max(player.roundCounter, entry.round);
  }
}

export function findPlayer(state, value) {
  const id = accountId(value);
  const player = state.players.find(item => item.accountId === id);
  assert(player, '找不到该玩家档案', 404);
  return player;
}

export function savePlayer(state, id, fields) {
  const current = state.players.find(player => player.accountId === id);
  if (current) return Object.assign(current, fields);
  const player = newPlayer(id, fields);
  state.players.push(player);
  return player;
}

function sampleDemo(ships, index, demoCatalog) {
  const eligible = ships.filter(ship => !ship.isEventOrTest);
  if (eligible.length < 60) return demoCatalog.filter((ship, i) => ship.tier >= 8 || i % 5 !== index);
  const shuffled = eligible.map(ship => ({ ship, order: Math.random() })).sort((a, b) => a.order - b.order).map(row => row.ship);
  const picks = new Set();
  for (const tier of TIERS) {
    const sameTier = shuffled.filter(ship => ship.tier === tier);
    const types = new Set();
    for (const ship of sameTier) {
      if (types.size >= 4) break;
      if (!types.has(ship.type)) picks.add(ship);
      types.add(ship.type);
    }
    for (const ship of sameTier.slice(0, 2)) picks.add(ship);
  }
  for (const ship of shuffled) {
    if (picks.size >= 54) break;
    if (ship.tier >= 5) picks.add(ship);
  }
  return [...picks].slice(0, 54);
}

const SNAPSHOT_FIELDS = ['pvpBattles', 'wins', 'damage'];
const SHIP_STAT_FIELDS = [...SNAPSHOT_FIELDS, 'frags', 'survived'];
const RESULTS = [null, 'win', 'loss'];
const SORTIE_MODES = ['solo', 'division'];
const validCount = value => Number.isSafeInteger(value) && value >= 0;

function readStats(value, keys) {
  object(value);
  return Object.fromEntries(keys.map(key => {
    assert(validCount(value[key]), '备份内的随机战绩无效');
    return [key, value[key]];
  }));
}

export function importBackup(state, input, uuid = () => crypto.randomUUID()) {
  object(input);
  assert(input.version === 1 && Array.isArray(input.players), '请选择本抽船器导出的 JSON 备份');
  assert(input.players.length <= 500 && Array.isArray(input.history ?? []), '备份数据格式无效');
  const imported = new Set();
  for (const raw of input.players) {
    const id = accountId(object(raw).accountId);
    assert(!imported.has(id), '备份包含重复的玩家档案');
    imported.add(id);
    assert(typeof raw.nickname === 'string' && raw.nickname.trim() && raw.nickname.length <= 100, '备份内的玩家昵称无效');
    assert(DEMO_IDS.includes(id) ? raw.syncMode === 'demo' : ['port', 'stats'].includes(raw.syncMode), '备份内的同步模式无效');
    const old = state.players.find(player => player.accountId === id);
    const fields = {
      nickname: raw.nickname, syncMode: raw.syncMode,
      syncedAt: typeof raw.syncedAt === 'string' && !Number.isNaN(Date.parse(raw.syncedAt)) ? raw.syncedAt : null,
    };
    for (const key of ['portShipIds', 'manualAddIds', 'soldShipIds', 'blacklistIds']) {
      assert(Array.isArray(raw[key] ?? []), '备份内的舰船列表无效');
      fields[key] = [...new Set((raw[key] ?? []).map(shipId))];
    }
    fields.shipBattles = Object.fromEntries(Object.entries(object(raw.shipBattles ?? {})).map(([key, battles]) => {
      assert(Number.isSafeInteger(battles) && battles >= 0, '备份内的战绩场数无效');
      return [shipId(key), battles];
    }));
    if (Object.hasOwn(raw, 'shipStats')) {
      fields.shipStats = Object.fromEntries(Object.entries(object(raw.shipStats)).map(([key, stats]) =>
        [shipId(key), readStats(stats, SHIP_STAT_FIELDS)]));
    }
    if (old?.syncMode === 'port' && fields.syncMode !== 'port') {
      fields.syncMode = 'port';
      fields.portShipIds = old.portShipIds;
      fields.syncedAt = old.syncedAt;
    }
    savePlayer(state, id, fields);
  }
  state.history = state.history.filter(entry => !imported.has(entry.accountId));
  for (const entry of input.history ?? []) {
    const id = accountId(object(entry).accountId);
    assert(imported.has(id) && Number.isSafeInteger(entry.round) && entry.round > 0 &&
      typeof entry.at === 'string' && !Number.isNaN(Date.parse(entry.at)), '备份内的出击记录无效');
    const { result = null, mode = 'solo', groupId = null, battleDamage = null, statsSnapshot = null, tier } = entry;
    assert(RESULTS.includes(result) && SORTIE_MODES.includes(mode) &&
      (groupId === null || typeof groupId === 'string' && /^[a-z\d_-]{1,80}$/i.test(groupId)) &&
      (battleDamage === null || validCount(battleDamage)) &&
      (tier === undefined || TIERS.includes(tier) || tier === MIXED_TIER), '备份内的出击战绩无效');
    state.history.push({
      entryId: uuid(), accountId: id, shipId: shipId(entry.shipId), at: entry.at, round: entry.round,
      result, mode, groupId, battleDamage, statsSnapshot: statsSnapshot === null ? null : readStats(statsSnapshot, SNAPSHOT_FIELDS),
      ...(tier !== undefined && { tier }),
    });
  }
  state.history.sort((a, b) => b.at.localeCompare(a.at) || b.round - a.round);
  for (const player of state.players.filter(item => imported.has(item.accountId))) rebuildCounts(player, state.history);
  if (input.preferences) state.preferences = preferencesFor(object(input.preferences));
  return imported.size;
}

export function confirmSortie(state, input, catalog, uuid = () => crypto.randomUUID()) {
  const { picks, requestId, mode: inputMode, tier } = Array.isArray(input) ? { picks: input } : object(input);
  assert(requestId == null || typeof requestId === 'string' && /^[a-z\d-]{16,80}$/i.test(requestId), '出击编号无效');
  assert(Array.isArray(picks) && picks.length >= 1 && picks.length <= 5, '请选择 1–5 艘战舰确认出击');
  const mode = inputMode ?? (picks.length > 1 ? 'division' : 'solo');
  assert(SORTIE_MODES.includes(mode), '出击模式无效');
  const rows = picks.map(pick => ({ accountId: accountId(object(pick).accountId), shipId: shipId(pick.shipId) }));
  assert(new Set(rows.map(row => row.accountId)).size === rows.length, '每位玩家只能确认一艘战舰');
  const players = rows.map(row => findPlayer(state, row.accountId));
  const previous = requestId && state.history.filter(entry => entry.requestId === requestId);
  if (previous?.length) {
    assert(previous.length === rows.length &&
      previous.every(entry => rows.some(row => row.accountId === entry.accountId && row.shipId === entry.shipId)), '出击编号已被其他阵容使用', 409);
    return { players: players.map(publicPlayer), entries: previous };
  }
  const known = new Map(catalog.map(ship => [ship.shipId, ship.tier]));
  for (const [i, { shipId: sid }] of rows.entries()) {
    const player = players[i];
    assert(known.has(sid) && shipIdsFor(player).has(String(sid)) &&
      !player.blacklistIds.includes(sid) && !player.soldShipIds.includes(sid), '阵容中的战舰已不可用，请重抽', 409);
  }
  if (tier !== undefined) {
    const allowed = tier === MIXED_TIER ? [10, 11] : TIERS.filter(value => value === tier);
    assert(mode === 'division' && rows.every(row => allowed.includes(known.get(row.shipId))), '分舰队档位无效');
  }
  const groupId = uuid();
  const at = new Date().toISOString();
  const entries = rows.map((row, i) => {
    const player = players[i];
    const sid = row.shipId;
    const round = ++player.roundCounter;
    player.drawCounts[sid] = { recentCount: (player.drawCounts[sid]?.recentCount ?? 0) + 1, lastRound: round };
    const stats = player.shipStats?.[sid];
    const statsSnapshot = stats ? { pvpBattles: stats.pvpBattles, wins: stats.wins, damage: stats.damage } : null;
    return {
      ...row, entryId: uuid(), at, round, mode, groupId, statsSnapshot, result: null, battleDamage: null,
      ...(tier !== undefined && { tier }), ...(requestId && { requestId }),
    };
  });
  state.history.unshift(...entries);
  return { players: players.map(publicPlayer), entries };
}

export function loadDemoPlayers(state, catalog, demoCatalog) {
  return DEMO_IDS.map((id, index) => {
    const previous = state.players.find(player => player.accountId === id);
    const ships = previous?.portShipIds ?? sampleDemo(catalog, index, demoCatalog).map(ship => ship.shipId);
    const player = previous ?? savePlayer(state, id, {
      nickname: ['演示·小英舰队', '演示·刘总舰队'][index], syncMode: 'demo', syncedAt: new Date().toISOString(),
      portShipIds: ships,
      shipBattles: Object.fromEntries(ships.map((sid, i) => [sid, (i * 19 + index * 7) % 87])),
    });
    if (!Object.keys(player.shipStats ?? {}).length) {
      player.shipStats = Object.fromEntries(ships.map((sid, i) => {
        const pvpBattles = Math.floor((player.shipBattles[sid] ?? 0) * 0.9);
        const wins = Math.round(pvpBattles * (0.44 + (i % 19) * 0.01));
        return [sid, {
          pvpBattles, wins, damage: pvpBattles * (27000 + (i % 23) * 3800),
          frags: Math.round(pvpBattles * (0.53 + (i % 12) * 0.08)), survived: Math.floor(pvpBattles * 0.38),
        }];
      }));
    }
    return player;
  });
}

export function withDemoCatalog(ships, demoCatalog) {
  const ids = new Set(ships.map(ship => ship.shipId));
  return [...ships, ...demoCatalog.filter(ship => !ids.has(ship.shipId))];
}

export function patchPlayerShip(player, input, catalogHasShip) {
  const sid = shipId(object(input).shipId);
  const match = /^(blacklist|sold|manual)_(add|remove)$/.exec(input.action);
  assert(match, '舰船操作无效');
  const field = { blacklist: 'blacklistIds', sold: 'soldShipIds', manual: 'manualAddIds' }[match[1]];
  const list = new Set(player[field]);
  if (match[2] === 'add') {
    assert(match[1] === 'manual' ? catalogHasShip(sid) : shipIdsFor(player).has(String(sid)), '此操作需要一艘已知的舰船', 404);
    list.add(sid);
  } else list.delete(sid);
  player[field] = [...list];
  return publicPlayer(player);
}

export function resetWeights(state, player) {
  state.history = state.history.filter(entry => entry.accountId !== player.accountId);
  rebuildCounts(player, state.history);
  return publicPlayer(player);
}

export function undoSortie(state, entryId) {
  const index = state.history.findIndex(entry => entry.entryId === entryId);
  assert(index >= 0, '找不到该出击记录', 404);
  const [entry] = state.history.splice(index, 1);
  const player = findPlayer(state, entry.accountId);
  rebuildCounts(player, state.history);
  return publicPlayer(player);
}

export function setSortieResult(state, entryId, result, applyGroup = false) {
  assert(RESULTS.includes(result) && typeof applyGroup === 'boolean', '出击胜负标记无效');
  const entry = state.history.find(item => item.entryId === entryId);
  assert(entry, '找不到该出击记录', 404);
  const entries = applyGroup && entry.groupId ? state.history.filter(item => item.groupId === entry.groupId) : [entry];
  for (const item of entries) item.result = result;
  return entries;
}

export function undoSortieGroup(state, groupId) {
  const entries = state.history.filter(entry => entry.groupId === groupId && entry.mode === 'division');
  assert(entries.length, '找不到该分舰队出击记录', 404);
  state.history = state.history.filter(entry => !entries.includes(entry));
  return [...new Set(entries.map(entry => entry.accountId))].map(id => {
    const player = findPlayer(state, id);
    rebuildCounts(player, state.history);
    return publicPlayer(player);
  });
}

export function reconcilePlayerStats(state, playerId, latestShipStats = {}) {
  const checked = new Set();
  const groups = new Map();
  for (const entry of state.history) {
    if (entry.mode === 'division' && entry.groupId) {
      if (!groups.has(entry.groupId)) groups.set(entry.groupId, []);
      groups.get(entry.groupId).push(entry);
    }
  }
  let count = 0;
  for (const entry of state.history) {
    const { accountId, shipId, statsSnapshot: base } = entry;
    const latest = latestShipStats[shipId];
    if (accountId !== playerId || !base || !latest || checked.has(shipId)) continue;
    if (latest.pvpBattles - base.pvpBattles !== 1) continue;
    // One WG battle can settle only the latest sortie with this baseline.
    checked.add(shipId);
    if (entry.result != null || entry.battleDamage != null) continue;
    const wins = latest.wins - base.wins;
    if (wins !== 0 && wins !== 1) continue;
    entry.result = wins ? 'win' : 'loss';
    const damage = latest.damage - base.damage;
    if (validCount(damage)) entry.battleDamage = damage;
    for (const teammate of entry.mode === 'division' ? groups.get(entry.groupId) ?? [] : []) {
      if (teammate.result == null) teammate.result = entry.result;
    }
    count++;
  }
  return count;
}

const SHARE_LISTS = ['soldShipIds', 'blacklistIds', 'manualAddIds'];

export function nicknameFor(value) {
  assert(typeof value === 'string' && value.trim() && value.length <= 100, '玩家昵称无效');
  return value.trim();
}

export function sharePayload(input) {
  const { version, members } = object(input);
  assert(version === 1 && Array.isArray(members) && members.length >= 1 && members.length <= 5, '小队分享需包含 1–5 位指挥官');
  const ids = new Set();
  return {
    version,
    members: members.map(raw => {
      const id = accountId(object(raw).accountId);
      assert(!DEMO_IDS.includes(id) && !ids.has(id), '小队分享包含演示或重复档案');
      ids.add(id);
      const member = { accountId: id, nickname: nicknameFor(raw.nickname) };
      for (const key of SHARE_LISTS) {
        const list = raw[key] ?? [];
        assert(Array.isArray(list) && list.length <= 5000, '小队分享中的舰船列表无效');
        member[key] = [...new Set(list.map(shipId))];
      }
      return member;
    }),
  };
}

export function collectSharedStats(members, loadStats) {
  return Promise.all(members.map(async member => {
    try {
      return { member, stats: await loadStats(member.accountId) };
    } catch (error) {
      return { member, error: error.message || '未能同步公开战绩' };
    }
  }));
}

export function mergeSharedMembers(state, results) {
  const failures = [];
  const players = results.map(({ member, stats, error }) => {
    const existing = state.players.find(player => player.accountId === member.accountId);
    const player = existing ?? savePlayer(state, member.accountId, { nickname: member.nickname, syncMode: 'stats', syncedAt: null });
    for (const key of SHARE_LISTS) player[key] = [...new Set([...player[key], ...member[key]])];
    if (stats) {
      player.shipBattles = { ...player.shipBattles, ...stats.shipBattles };
      player.shipStats = { ...player.shipStats, ...stats.shipStats };
      if (player.syncMode === 'stats') {
        player.portShipIds = [...new Set([...player.portShipIds, ...stats.portShipIds])];
        player.syncedAt = new Date().toISOString();
      }
    } else failures.push({ nickname: player.nickname, message: error });
    return publicPlayer(player);
  });
  return { players, failures };
}
