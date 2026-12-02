import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readConfig } from './src/config.mjs';
import { createWgClient, HIDDEN_STATS, NEED_REAUTH, parseAuthCallback, WgError } from './src/wg-api.mjs';
import { fetchShipImage } from './src/wg-data.mjs';
import { createStore } from './src/store.mjs';
import { parseShipImageUrl } from './public/ship-image.mjs';
import {
  accountId, assert, collectSharedStats, confirmSortie, DEMO_IDS, filtersFor, findPlayer, HttpError,
  importBackup, loadDemoPlayers, mergeSharedMembers, object, patchPlayerShip, publicPlayer,
  reconcilePlayerStats, resetWeights, savePlayer, setSortieResult, sharePayload, shipId, undoSortie, undoSortieGroup, withDemoCatalog,
} from './public/player-state.mjs';
import { drawDivision, drawSolo, MIXED_TIER, preferencesFor, TIERS } from './src/picker-engine.mjs';
import demoCatalog from './public/demo-ships.json' with { type: 'json' };

const DAY = 24 * 60 * 60 * 1000;
const STATIC = {
  '/': ['public/index.html', 'text/html'],
  '/styles.css': ['public/styles.css', 'text/css'],
  '/app.js': ['public/app.js', 'text/javascript'],
  '/picker-engine.mjs': ['public/picker-engine.mjs', 'text/javascript'],
  '/player-state.mjs': ['public/player-state.mjs', 'text/javascript'],
  '/ship-image.mjs': ['public/ship-image.mjs', 'text/javascript'],
  '/client-store.js': ['public/client-store.js', 'text/javascript'],
  '/share.js': ['public/share.js', 'text/javascript'],
  '/demo-ships.json': ['public/demo-ships.json', 'application/json'],
};

async function readBody(req) {
  assert(req.headers['content-type']?.split(';')[0].trim() === 'application/json', '请求需使用 application/json', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= 8 * 1024 * 1024) chunks.push(chunk);
  }
  assert(size <= 8 * 1024 * 1024, '导入文件超过 8 MB', 413);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'JSON 格式无效');
  }
}

function json(res, payload, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function redirect(res, location, headers = {}) {
  res.writeHead(302, { Location: location, ...headers });
  res.end();
}

export async function createApp(config, wg = createWgClient(config), fetchImpl = fetch) {
  const store = await createStore(config.dataDir);
  let updatingCatalog;
  let catalogError = null;
  const pendingLogins = new Map();

  function refreshEncyclopedia() {
    if (!updatingCatalog) {
      catalogError = null;
      updatingCatalog = (async () => {
        const ships = await wg.encyclopedia();
        assert(ships.length, 'WG 百科暂无可用舰船', 502);
        const snapshot = { updatedAt: new Date().toISOString(), ships };
        await store.saveCatalog(snapshot);
        return snapshot;
      })().catch(error => {
        catalogError = error instanceof WgError || error instanceof HttpError ? error.message : '未能更新本地百科缓存';
        throw error;
      }).finally(() => { updatingCatalog = undefined; });
    }
    return updatingCatalog;
  }

  function catalogInfo() {
    return {
      shipCount: store.catalog?.ships.length ?? 0, updatedAt: store.catalog?.updatedAt ?? null,
      refreshing: Boolean(updatingCatalog), error: catalogError,
    };
  }

  function catalogShips() {
    return withDemoCatalog(store.catalog?.ships ?? [], demoCatalog);
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https://*.wgcdn.co https://*.wargaming.net data:; frame-ancestors 'none'; base-uri 'none'");
    const host = req.headers.host ?? '';
    assert(/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host), '请从本机地址打开抽船器', 403);
    const origin = new URL(`http://${host}`).origin;
    const url = new URL(req.url, origin);
    assert(url.origin === origin, '请求地址无效', 403);
    const path = url.pathname;
    const method = req.method;
    if (!['GET', 'HEAD'].includes(method)) {
      assert(req.headers['sec-fetch-site'] !== 'cross-site' &&
        (!req.headers.origin || req.headers.origin === origin), '拒绝跨站修改本地档案', 403);
    }

    if (['GET', 'HEAD'].includes(method) && Object.hasOwn(STATIC, path)) {
      const [file, type] = STATIC[path];
      const content = await readFile(new URL(file, config.root));
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Content-Length': content.length });
      return res.end(method === 'HEAD' ? undefined : content);
    }

    if (method === 'GET' && path === '/api/health') {
      return json(res, { ok: true, mode: 'local', realm: config.realm, hasAppId: Boolean(config.appId) });
    }
    if (method === 'GET' && path === '/api/ship-image') {
      const target = parseShipImageUrl(url.searchParams.get('u'));
      assert(target, '舰船图片地址无效');
      let upstream;
      let bytes;
      try {
        upstream = await fetchShipImage(target, fetchImpl);
        bytes = Buffer.from(await upstream.arrayBuffer());
      } catch {
        throw new WgError('未能加载 WG 舰船图片');
      }
      res.writeHead(200, {
        'Content-Type': upstream.headers.get('Content-Type'),
        'Content-Length': bytes.length,
        'Cache-Control': 'public, max-age=86400',
        'Content-Security-Policy': "sandbox; default-src 'none'",
      });
      return res.end(bytes);
    }
    if (method === 'GET' && path === '/api/bootstrap') {
      const { players, preferences, history } = store.state;
      return json(res, { ok: true, config: { realm: config.realm, hasAppId: Boolean(config.appId) },
        encyclopedia: catalogInfo(), players: players.map(publicPlayer), preferences, history });
    }
    if (method === 'GET' && path === '/api/encyclopedia') {
      if (url.searchParams.get('refresh') === '1') {
        const ships = await wg.encyclopedia();
        assert(ships.length, 'WG 百科暂无可用舰船', 502);
        return json(res, { ok: true, shipCount: ships.length, updatedAt: new Date().toISOString(),
          refreshing: false, error: null, ships: withDemoCatalog(ships, demoCatalog) });
      }
      return json(res, { ok: true, ...catalogInfo(), ships: catalogShips() });
    }
    if (method === 'POST' && path === '/api/encyclopedia/refresh') {
      await refreshEncyclopedia();
      return json(res, { ok: true, ...catalogInfo(), ships: catalogShips() });
    }
    if (method === 'GET' && path === '/api/auth/login') {
      if (url.hostname.toLowerCase() !== 'localhost') {
        const portSuffix = url.port ? `:${url.port}` : '';
        return redirect(res, `http://localhost${portSuffix}/api/auth/login`);
      }
      const state = randomUUID();
      const target = wg.loginUrl(`${origin}/api/auth/callback?state=${state}`);
      const now = Date.now();
      for (const [key, expiresAt] of pendingLogins) if (expiresAt <= now) pendingLogins.delete(key);
      pendingLogins.set(state, now + 600_000);
      return redirect(res, target, { 'Set-Cookie': `wg_login=${state}; HttpOnly; SameSite=Lax; Path=/api/auth/callback; Max-Age=600` });
    }
    if (method === 'GET' && path === '/api/auth/callback') {
      const cookie = (req.headers.cookie ?? '').split(';').map(value => value.trim()).find(value => value.startsWith('wg_login='))?.slice(9);
      res.setHeader('Set-Cookie', 'wg_login=; HttpOnly; SameSite=Lax; Path=/api/auth/callback; Max-Age=0');
      try {
        assert(cookie && cookie === url.searchParams.get('state') && pendingLogins.get(cookie) > Date.now(),
          '登录会话已失效，请重新点击 WG 登录', 400);
        pendingLogins.delete(cookie);
        const credentials = parseAuthCallback(url.searchParams);
        const fields = await wg.exactPort(credentials.accountId, credentials.accessToken);
        await store.update(state => savePlayer(state, credentials.accountId, {
          ...fields, ...credentials, syncMode: 'port', syncedAt: new Date().toISOString(),
        }));
        return redirect(res, `/?auth=ok&accountId=${credentials.accountId}`);
      } catch (error) {
        const message = error instanceof HttpError || error instanceof WgError ? error.message : '无法保存港口，请重试';
        return redirect(res, `/?auth=error&message=${encodeURIComponent(message)}`);
      }
    }
    if (method === 'GET' && path === '/api/wg/search-player') {
      const query = url.searchParams.get('q')?.trim() ?? '';
      assert(/^[a-z\d_-]{3,24}$/i.test(query), '请输入至少 3 个字符的亚服昵称（字母、数字、下划线或连字符）');
      return json(res, { ok: true, players: await wg.searchPlayers(query) });
    }
    if (method === 'GET' && path === '/api/wg/player-ships') {
      const id = url.searchParams.get('accountId') ?? '';
      assert(/^\d{1,15}$/.test(id), '玩家 ID 无效');
      try {
        return json(res, { ok: true, ...await wg.shipStats(id) });
      } catch (error) {
        if (error instanceof WgError && error.message === HIDDEN_STATS) {
          throw new HttpError(422, '该玩家在 WG 官网隐藏了公开战绩，无法通过昵称直接读取船池');
        }
        throw error;
      }
    }
    if (method === 'POST' && path === '/api/players/import-share') {
      const { members } = sharePayload(await readBody(req));
      const results = await collectSharedStats(members, async id => {
        try { return await wg.shipStats(id); }
        catch (error) {
          if (error instanceof WgError) throw error;
          throw new HttpError(502, '未能同步公开战绩');
        }
      });
      return json(res, { ok: true, ...await store.update(state => mergeSharedMembers(state, results)) });
    }
    if (method === 'POST' && path === '/api/players/import-nickname') {
      const input = object(await readBody(req));
      const id = accountId(input.accountId);
      assert(!DEMO_IDS.includes(id) && typeof input.nickname === 'string' && input.nickname.trim() && input.nickname.length <= 100, '玩家信息无效');
      const existing = store.state.players.find(player => player.accountId === id && player.syncMode === 'port');
      if (existing) return json(res, { ok: true, player: publicPlayer(existing) });
      const fields = await wg.shipStats(id);
      const player = await store.update(state => {
        const current = state.players.find(item => item.accountId === id);
        if (current?.syncMode === 'port') return current;
        return savePlayer(state, id, { ...fields, nickname: input.nickname.trim(), syncMode: 'stats', syncedAt: new Date().toISOString() });
      });
      return json(res, { ok: true, player: publicPlayer(player) });
    }
    if (method === 'POST' && path === '/api/players/demo') {
      const players = await store.update(state => loadDemoPlayers(state, store.catalog?.ships ?? [], demoCatalog));
      return json(res, { ok: true, players: players.map(publicPlayer) });
    }
    if (method === 'DELETE' && path === '/api/players/demo') {
      await store.update(state => {
        state.players = state.players.filter(player => player.syncMode !== 'demo');
        state.history = state.history.filter(entry => !DEMO_IDS.includes(entry.accountId));
      });
      return json(res, { ok: true });
    }
    const playerRoute = /^\/api\/players\/([^/]+)(?:\/(refresh|ships|reset-weights))?$/.exec(path);
    if (playerRoute) {
      const [, id, action] = playerRoute;
      if (method === 'DELETE' && !action) {
        await store.update(state => {
          findPlayer(state, id);
          state.players = state.players.filter(player => player.accountId !== id);
          state.history = state.history.filter(entry => entry.accountId !== id);
        });
        return json(res, { ok: true });
      }
      if (method === 'POST' && action === 'refresh') {
        const old = findPlayer(store.state, id);
        if (old.syncMode === 'demo') return json(res, { ok: true, player: publicPlayer(old), reconciledCount: 0 });
        if (old.syncMode === 'port' && !publicPlayer(old).hasValidToken) {
          return json(res, { ok: false, needReauth: true, message: NEED_REAUTH }, 401);
        }
        const fields = old.syncMode === 'port' ? await wg.exactPort(id, old.accessToken) : await wg.shipStats(id);
        const result = await store.update(state => {
          const current = findPlayer(state, id);
          let reconciledCount = 0;
          if (current.syncMode === old.syncMode && current.accessToken === old.accessToken) {
            if (old.syncMode === 'stats') {
              fields.portShipIds = [...new Set([...current.portShipIds, ...fields.portShipIds])];
              fields.shipBattles = { ...current.shipBattles, ...fields.shipBattles };
            }
            reconciledCount = reconcilePlayerStats(state, id, fields.shipStats);
            Object.assign(current, fields, {
              shipStats: { ...current.shipStats, ...fields.shipStats }, syncedAt: new Date().toISOString(),
            });
          }
          return { player: publicPlayer(current), reconciledCount };
        });
        return json(res, { ok: true, ...result });
      }
      if (method === 'PATCH' && action === 'ships') {
        const input = await readBody(req);
        const player = await store.update(state => patchPlayerShip(findPlayer(state, id), input,
          sid => catalogShips().some(ship => ship.shipId === sid)));
        return json(res, { ok: true, player });
      }
      if (method === 'POST' && action === 'reset-weights') {
        const player = await store.update(state => resetWeights(state, findPlayer(state, id)));
        return json(res, { ok: true, player });
      }
    }
    if (method === 'PATCH' && path === '/api/preferences') {
      const input = object(await readBody(req));
      const preferences = await store.update(state => {
        state.preferences = preferencesFor({ ...state.preferences, ...input });
        return state.preferences;
      });
      return json(res, { ok: true, preferences });
    }
    if (method === 'POST' && path === '/api/draw/solo') {
      const input = object(await readBody(req));
      const state = store.state;
      return json(res, { ok: true, ...drawSolo(findPlayer(state, input.accountId), catalogShips(), filtersFor(input.filters),
        { ...state.preferences, ...input.preferences }) });
    }
    if (method === 'POST' && path === '/api/draw/division') {
      const input = object(await readBody(req));
      const state = store.state;
      const roster = input.members ?? input.accountIds;
      assert(Array.isArray(roster) && roster.length >= 2 && roster.length <= 5, '请选择 2–5 位不同的队友');
      const members = roster.map(item => typeof item === 'object'
        ? { player: findPlayer(state, object(item).accountId), types: filtersFor({ types: item.types }).types }
        : { player: findPlayer(state, item) });
      assert(new Set(members.map(member => member.player.accountId)).size === members.length, '分舰队成员不可重复');
      const options = {};
      if (input.rerollMemberId != null) {
        assert((TIERS.includes(input.lockedTier) || input.lockedTier === MIXED_TIER) &&
          Array.isArray(input.lockedPicks) && input.lockedPicks.length <= members.length, '锁定阵容格式无效');
        options.rerollMemberId = accountId(input.rerollMemberId);
        options.lockedTier = input.lockedTier;
        options.lockedPicks = input.lockedPicks.map(pick => ({ accountId: accountId(object(pick).accountId), shipId: shipId(pick.shipId) }));
      }
      const result = drawDivision(members, catalogShips(), filtersFor(input.filters), { ...state.preferences, ...input.preferences },
        object(input.rules ?? {}), options);
      return json(res, { ok: Boolean(result.picks), ...result });
    }
    if (method === 'POST' && path === '/api/draw/confirm') {
      const input = await readBody(req);
      const result = await store.update(state => confirmSortie(state, input, catalogShips(), randomUUID));
      return json(res, { ok: true, ...result });
    }
    const historyGroup = /^\/api\/history\/group\/([^/]+)$/.exec(path);
    if (method === 'DELETE' && historyGroup) {
      const players = await store.update(state => undoSortieGroup(state, historyGroup[1]));
      return json(res, { ok: true, players });
    }
    const historyEntry = /^\/api\/history\/([^/]+)$/.exec(path);
    if (historyEntry) {
      const [, id] = historyEntry;
      if (method === 'PATCH') {
        const { result, applyGroup } = object(await readBody(req));
        const entries = await store.update(state => setSortieResult(state, id, result, applyGroup));
        return json(res, { ok: true, entries });
      }
      if (method === 'DELETE') {
        const player = await store.update(state => undoSortie(state, id));
        return json(res, { ok: true, player });
      }
    }
    if (method === 'GET' && path === '/api/export') {
      const { players, preferences, history } = store.state;
      res.setHeader('Content-Disposition', 'attachment; filename="wows-ship-picker-backup.json"');
      return json(res, { version: 1, players: players.map(publicPlayer), preferences, history });
    }
    if (method === 'POST' && path === '/api/import') {
      const input = await readBody(req);
      const imported = await store.update(state => importBackup(state, input, randomUUID));
      return json(res, { ok: true, imported });
    }
    return json(res, { ok: false, message: '找不到这个页面或接口' }, 404);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      const known = error instanceof HttpError || error instanceof WgError;
      if (!known) console.error('本地请求失败', error.code ?? error.name);
      if (!res.headersSent) json(res, {
        ok: false, message: known ? error.message : '本地服务处理失败，请检查 data 目录和服务日志',
        ...(error.needReauth && { needReauth: true }),
      }, known ? error.status : 500);
      else res.end();
    });
  });
  return {
    server,
    startCatalogRefresh() {
      if (config.appId && (!store.catalog || Date.now() - Date.parse(store.catalog.updatedAt) >= DAY)) {
        refreshEncyclopedia().catch(() => {});
      }
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const config = readConfig();
  const app = await createApp(config);
  app.server.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? `端口 ${config.port} 已被占用，请检查是否已有抽船器在运行` : error.code);
    process.exitCode = 1;
  });
  app.server.listen(config.port, config.host, () => {
    const host = config.host === '::1' ? '[::1]' : config.host;
    const url = `http://${host}:${config.port}`;
    console.log(`港口随机抽船器 ${url}`);
    if (process.platform === 'win32' && process.argv.includes('--open')) {
      const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', windowsHide: true });
      browser.on('error', () => console.log(`请在浏览器中打开 ${url}`));
      browser.unref();
    }
    app.startCatalogRefresh();
  });
}
