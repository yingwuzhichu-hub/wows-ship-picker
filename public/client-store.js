import { DEFAULT_PREFERENCES, drawDivision, drawSolo, preferencesFor } from './picker-engine.mjs';
import {
  accountId, assert, collectSharedStats, confirmSortie, filtersFor, findPlayer, importBackup,
  loadDemoPlayers, mergeSharedMembers, nicknameFor, object, patchPlayerShip, publicPlayer, reconcilePlayerStats, resetWeights,
  savePlayer, setSortieResult, sharePayload, undoSortie, undoSortieGroup, withDemoCatalog,
} from './player-state.mjs';

const STATE_KEY = 'wows-ship-picker:v1';
const CATALOG_KEY = 'wows-ship-picker:catalog:v1';
const DAY = 24 * 60 * 60 * 1000;

export async function requestJson(path, method = 'GET', body, signal) {
  const options = { method, signal, ...(path.startsWith('/api/') && { cache: 'no-store' }) };
  if (body !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  const reply = await fetch(path, options);
  const data = await reply.json().catch(() => {
    throw new Error('服务未返回有效数据，请稍后重试');
  });
  if (!reply.ok || !data || data.ok === false) throw Object.assign(new Error(data?.message ?? '操作未能完成'), { data });
  return data;
}

function read(key) {
  try { return JSON.parse(globalThis.localStorage.getItem(key)); } catch { return null; }
}

export function createClientStore(config, request = requestJson) {
  let state = { version: 1, players: [], preferences: { ...DEFAULT_PREFERENCES }, history: [] };
  let memoryOnly = false;
  let demoCatalog = [];
  let demoRequest;
  const cached = read(CATALOG_KEY);
  let catalog = cached?.realm === config.realm && Array.isArray(cached.ships) ? cached : null;
  let catalogError = null;
  let refreshPending;

  function currentState() {
    if (!memoryOnly) {
      const saved = read(STATE_KEY);
      if (saved?.version === 1 && Array.isArray(saved.players) && Array.isArray(saved.history)) state = saved;
    }
    return state;
  }

  function update(change) {
    const commit = async () => {
      const next = structuredClone(currentState());
      const result = change(next);
      if (!memoryOnly) {
        const serialized = JSON.stringify(next);
        try {
          globalThis.localStorage.setItem(STATE_KEY, serialized);
        } catch {
          try {
            globalThis.localStorage.removeItem(CATALOG_KEY);
            globalThis.localStorage.setItem(STATE_KEY, serialized);
          } catch {
            memoryOnly = true;
          }
        }
      }
      state = next;
      return result;
    };
    // Keep read-modify-write atomic across tabs on browsers with Web Locks.
    return globalThis.navigator?.locks && !memoryOnly ? navigator.locks.request(STATE_KEY, commit) : commit();
  }

  function loadDemoCatalog() {
    demoRequest ??= request('/demo-ships.json').then(ships => {
      demoCatalog = ships;
    }).catch(error => {
      demoRequest = undefined;
      throw error;
    });
    return demoRequest;
  }

  function catalogInfo() {
    return {
      shipCount: catalog?.ships.length ?? 0, updatedAt: catalog?.updatedAt ?? null,
      refreshing: Boolean(refreshPending), error: catalogError,
    };
  }

  function ships() { return withDemoCatalog(catalog?.ships ?? [], demoCatalog); }
  async function catalogSnapshot() {
    await loadDemoCatalog();
    return { ok: true, ...catalogInfo(), ships: ships() };
  }

  async function loadCatalog(refresh) {
    if (refreshPending) return refreshPending;
    if (!refresh && (!config.hasAppId || Date.now() - Date.parse(catalog?.updatedAt) < DAY)) return catalogSnapshot();
    refreshPending = (async () => {
      try {
        const data = await request(`/api/encyclopedia${refresh ? '?refresh=1' : ''}`);
        if (data.shipCount && Array.isArray(data.ships) && data.updatedAt) {
          catalog = { realm: config.realm, updatedAt: data.updatedAt, ships: data.ships };
          try { globalThis.localStorage.setItem(CATALOG_KEY, JSON.stringify(catalog)); } catch { /* Keep the in-memory catalog. */ }
        }
        catalogError = data.error ?? null;
      } catch (error) {
        catalogError = error.message;
        if (refresh) throw error;
      } finally {
        refreshPending = undefined;
      }
      return catalogSnapshot();
    })();
    return refreshPending;
  }

  function playerStats(id, refresh = false) {
    return request(`/api/wg/player-ships?accountId=${encodeURIComponent(id)}${refresh ? '&refresh=1' : ''}`);
  }

  async function syncPlayer(id, nickname) {
    assert(/^\d{1,15}$/.test(id), '玩家 ID 无效');
    const refresh = nickname === undefined;
    const { portShipIds, shipBattles, shipStats } = await playerStats(id, refresh);
    return update(draft => {
      const player = refresh ? findPlayer(draft, id) : savePlayer(draft, id, { nickname });
      const reconciledCount = refresh ? reconcilePlayerStats(draft, id, shipStats) : 0;
      Object.assign(player, {
        portShipIds: [...new Set([...player.portShipIds, ...portShipIds])],
        shipBattles: { ...player.shipBattles, ...shipBattles },
        shipStats: { ...player.shipStats, ...shipStats },
        syncMode: 'stats', syncedAt: new Date().toISOString(),
      });
      return { player: publicPlayer(player), reconciledCount };
    });
  }

  const operations = {
    'GET /api/bootstrap': () => {
      const { players, preferences, history } = currentState();
      return { config, encyclopedia: catalogInfo(), players: players.map(publicPlayer), preferences, history };
    },
    'GET /api/encyclopedia': () => loadCatalog(false),
    'POST /api/encyclopedia/refresh': () => loadCatalog(true),
    'POST /api/players/demo': async () => {
      await loadDemoCatalog();
      return update(draft => ({ players: loadDemoPlayers(draft, catalog?.ships ?? [], demoCatalog).map(publicPlayer) }));
    },
    'DELETE /api/players/demo': () => update(draft => {
      const ids = new Set(draft.players.filter(player => player.syncMode === 'demo').map(player => player.accountId));
      draft.players = draft.players.filter(player => !ids.has(player.accountId));
      draft.history = draft.history.filter(entry => !ids.has(entry.accountId));
    }),
    'POST /api/players/import-nickname': ({ accountId: id, nickname }) => syncPlayer(accountId(id), nicknameFor(nickname)),
    'POST /api/players/import-share': async input => {
      const { members } = sharePayload(input);
      const results = await collectSharedStats(members, playerStats);
      return update(draft => mergeSharedMembers(draft, results));
    },
    'PATCH /api/preferences': body => update(draft => ({
      preferences: (draft.preferences = preferencesFor({ ...draft.preferences, ...body })),
    })),
    'POST /api/draw/solo': input => {
      const saved = currentState();
      return drawSolo(findPlayer(saved, input.accountId), ships(), filtersFor(input.filters), { ...saved.preferences, ...input.preferences });
    },
    'POST /api/draw/division': input => {
      const saved = currentState();
      const members = input.members.map(({ accountId: id, types }) => ({ player: findPlayer(saved, id), types }));
      const result = drawDivision(members, ships(), filtersFor(input.filters),
        { ...saved.preferences, ...input.preferences }, input.rules, input);
      assert(result.picks, result.message || '没有可以出击的阵容');
      return result;
    },
    'POST /api/draw/confirm': input => update(draft => confirmSortie(draft, input, ships())),
    'GET /api/export': () => {
      const { players, preferences, history } = currentState();
      return { version: 1, players: players.map(publicPlayer), preferences, history };
    },
    'POST /api/import': input => update(draft => {
      const imported = importBackup(draft, input);
      for (const player of draft.players) {
        if (player.syncMode === 'port') player.syncMode = 'stats';
      }
      return { imported };
    }),
  };

  async function api(path, method = 'GET', body, signal) {
    if (method === 'GET' && path.startsWith('/api/wg/')) return request(path, method, body, signal);
    path = path.split('?')[0];
    const operation = operations[`${method} ${path}`];
    if (operation) return { ok: true, ...await operation(body) };
    const playerRoute = /^\/api\/players\/([^/]+)(?:\/(refresh|ships|reset-weights))?$/.exec(path);
    if (playerRoute) {
      const [, id, action] = playerRoute;
      if (method === 'POST' && action === 'refresh') {
        const player = findPlayer(currentState(), id);
        const result = player.syncMode === 'demo' ? { player: publicPlayer(player), reconciledCount: 0 } : await syncPlayer(id);
        return { ok: true, ...result };
      }
      return { ok: true, ...await update(draft => {
        const player = findPlayer(draft, id);
        if (method === 'DELETE' && !action) {
          draft.players = draft.players.filter(item => item.accountId !== id);
          draft.history = draft.history.filter(entry => entry.accountId !== id);
          return {};
        }
        if (method === 'PATCH' && action === 'ships') {
          return { player: patchPlayerShip(player, body, sid => ships().some(ship => ship.shipId === sid)) };
        }
        assert(method === 'POST' && action === 'reset-weights', '找不到这个操作', 404);
        return { player: resetWeights(draft, player) };
      }) };
    }
    const historyGroup = /^\/api\/history\/group\/([^/]+)$/.exec(path);
    if (method === 'DELETE' && historyGroup) {
      return { ok: true, players: await update(draft => undoSortieGroup(draft, historyGroup[1])) };
    }
    const historyEntry = /^\/api\/history\/([^/]+)$/.exec(path);
    if (historyEntry) {
      const [, id] = historyEntry;
      if (method === 'PATCH') {
        const { result, applyGroup } = object(body);
        return { ok: true, entries: await update(draft => setSortieResult(draft, id, result, applyGroup)) };
      }
      if (method === 'DELETE') {
        return { ok: true, player: await update(draft => undoSortie(draft, id)) };
      }
    }
    throw new Error('找不到这个操作');
  }

  return { api, catalogSnapshot, get memoryOnly() { return memoryOnly; } };
}
