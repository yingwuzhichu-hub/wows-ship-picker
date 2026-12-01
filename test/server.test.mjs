import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { HIDDEN_STATS, WgError } from '../src/wg-api.mjs';
import demoCatalog from '../public/demo-ships.json' with { type: 'json' };

async function setup(t, overrides = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'wows-picker-test-'));
  const app = await createApp({
    root: new URL('../', import.meta.url), dataDir, realm: 'asia', appId: 'mock-app-id',
  }, {
    encyclopedia: async () => { throw new WgError('离线', 502); },
    loginUrl: callback => 'https://api.worldoftanks.asia/wot/auth/login/?' + new URLSearchParams({ redirect_uri: callback }),
    ...overrides,
  });
  await new Promise(resolve => app.server.listen(0, 'localhost', resolve));
  t.after(async () => {
    await new Promise(resolve => app.server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const origin = `http://localhost:${app.server.address().port}`;
  const request = (path, method = 'GET', body, headers = {}) => fetch(origin + path, {
    method, redirect: 'manual', headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const api = async (...args) => {
    const response = await request(...args);
    return { status: response.status, ...(await response.json()) };
  };
  return { request, api, dataDir };
}

test('离线流程，确认的原子性、并发与重试，撤销、备份及示例移除', async t => {
  const { request, api, dataDir } = await setup(t);
  assert.equal((await request('/')).status, 200);
  assert.equal((await request('/.env')).status, 404);
  assert.equal((await api('/api/bootstrap')).encyclopedia.shipCount, 0);
  assert.equal((await api('/api/encyclopedia/refresh', 'POST')).status, 502);
  const catalog = await api('/api/encyclopedia');
  assert.equal(catalog.ships.length, 30);
  const { players } = await api('/api/players/demo', 'POST');
  const [a, b] = players.map(item => item.accountId);
  const solo = await api('/api/draw/solo', 'POST', { accountId: a });
  assert.ok(solo.pick.ship.shipId);
  assert.equal((await api('/api/bootstrap')).players[0].roundCounter, 0);
  const members = [a, b];
  const lineup = await api('/api/draw/division', 'POST', { members, filters: { tiers: [8] }, rules: { noDuplicateShip: true } });
  assert.equal(lineup.tier, 8);
  const picks = lineup.picks.map(pick => ({ accountId: pick.accountId, shipId: pick.ship.shipId }));
  const reroll = await api('/api/draw/division', 'POST', { members, rerollMemberId: a, lockedTier: lineup.tier,
    lockedPicks: picks, rules: { noDuplicateShip: true } });
  assert.equal(reroll.pick.accountId, a);
  assert.notEqual(reroll.pick.ship.shipId, picks[1].shipId);
  const bad = await api('/api/draw/confirm', 'POST', [picks[0], { ...picks[1], shipId: 100 }]);
  assert.equal(bad.status, 409);
  assert.equal((await api('/api/bootstrap')).history.length, 0);
  const input = { picks, requestId: 'test-confirm-once-0001' };
  const confirmations = await Promise.all([api('/api/draw/confirm', 'POST', input), api('/api/draw/confirm', 'POST', input)]);
  assert.deepEqual(confirmations[0].entries, confirmations[1].entries);
  const [entry] = confirmations[0].entries;
  const restore = await api(`/api/history/${entry.entryId}`, 'DELETE');
  assert.equal(restore.player.roundCounter, 0);
  assert.deepEqual(restore.player.drawCounts, {});
  const blacklist = { shipId: picks[0].shipId, action: 'blacklist_add' };
  const patch = await api(`/api/players/${a}/ships`, 'PATCH', blacklist);
  assert.deepEqual(patch.player.blacklistIds, [blacklist.shipId]);
  const exportResponse = await request('/api/export');
  assert.match(exportResponse.headers.get('content-disposition'), /backup\.json/);
  const backup = await exportResponse.json();
  await api('/api/players/demo', 'DELETE');
  assert.equal((await api('/api/bootstrap')).players.length, 0);
  assert.equal((await api('/api/import', 'POST', backup)).imported, 2);
  assert.equal((await api('/api/bootstrap')).history.length, 1);
  assert.equal((await api(`/api/players/${b}/reset-weights`, 'POST')).player.roundCounter, 0);
  const disk = JSON.parse(await readFile(join(dataDir, 'store.json'), 'utf8'));
  assert.deepEqual(disk.players[0].blacklistIds, [blacklist.shipId]);
  assert.equal(disk.history.length, 0);
});

test('WG 回调验证、隐藏战绩、档案刷新及令牌脱敏', async t => {
  let fetchCount = 0;
  const { request, api } = await setup(t, {
    exactPort: async (_accountId, _token) => ({ nickname: '精确港口', portShipIds: [9, 10] }),
    shipStats: async accountId => {
      if (accountId === '42') throw new WgError(HIDDEN_STATS, 422);
      return { portShipIds: [++fetchCount], shipBattles: { [fetchCount]: 23 } };
    },
  });
  const hidden = await api('/api/players/import-nickname', 'POST', { accountId: '42', nickname: 'Hidden' });
  assert.equal(hidden.message, HIDDEN_STATS);
  await api('/api/players/import-nickname', 'POST', { accountId: '43', nickname: 'Public' });
  await api('/api/players/43/ships', 'PATCH', { action: 'sold_add', shipId: 1 });
  const stats = await api('/api/players/43/refresh', 'POST');
  assert.deepEqual(stats.player.portShipIds, [1, 2]);
  assert.deepEqual(stats.player.soldShipIds, [1]);

  const login = await request('/api/auth/login');
  const target = new URL(login.headers.get('location'));
  assert.equal(target.host, 'api.worldoftanks.asia');
  const callback = new URL(target.searchParams.get('redirect_uri'));
  callback.searchParams.set('status', 'ok');
  callback.searchParams.set('account_id', '43');
  callback.searchParams.set('access_token', 'fake-test-token-123456789');
  callback.searchParams.set('expires_at', String(Math.floor(Date.now() / 1000) + 60));
  const route = callback.pathname + callback.search;
  assert.match((await request(route)).headers.get('location'), /^\/\?auth=error/);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await request(route, 'GET', undefined, { Cookie: cookie })).headers.get('location'), '/?auth=ok&accountId=43');
  assert.match((await request(route, 'GET', undefined, { Cookie: cookie })).headers.get('location'), /^\/\?auth=error/);
  const { players: [profile] } = await api('/api/bootstrap');
  assert.equal(profile.nickname, '精确港口');
  assert.deepEqual(profile.portShipIds, [9, 10]);
  assert.deepEqual(profile.soldShipIds, [1]);
  assert.equal(profile.hasValidToken, true);
  assert.equal(Object.hasOwn(profile, 'accessToken'), false);
  const backup = await api('/api/export');
  assert.equal(JSON.stringify(backup).includes('fake-test-token'), false);
  await api('/api/players/43', 'DELETE');
  await api('/api/import', 'POST', backup);
  assert.equal((await api('/api/players/43/refresh', 'POST')).needReauth, true);
});

test('本地健康检查、浏览器模式静态资源、船池代理与小队合并', async t => {
  const { shipId } = demoCatalog[0];
  const { api, request, dataDir } = await setup(t, {
    encyclopedia: async () => demoCatalog,
    shipStats: async id => {
      if (id === '2') throw new WgError(HIDDEN_STATS, 422);
      return { portShipIds: [shipId], shipBattles: { [shipId]: 7 } };
    },
  });
  assert.deepEqual(await api('/api/health'), { status: 200, ok: true, mode: 'local', realm: 'asia', hasAppId: true });
  for (const asset of ['client-store.js', 'picker-engine.mjs', 'player-state.mjs', 'share.js', 'demo-ships.json']) {
    assert.equal((await request(`/${asset}`, 'HEAD')).status, 200);
  }
  assert.equal((await api('/api/encyclopedia?refresh=1')).shipCount, demoCatalog.length);
  await assert.rejects(readFile(join(dataDir, 'encyclopedia-cache.json')), { code: 'ENOENT' });
  assert.equal((await api('/api/wg/player-ships?accountId=demo-xiaoying')).status, 400);
  assert.equal((await api('/api/wg/player-ships?accountId=2')).status, 422);
  assert.deepEqual((await api('/api/wg/player-ships?accountId=1')).portShipIds, [shipId]);
  await assert.rejects(readFile(join(dataDir, 'store.json')), { code: 'ENOENT' });
  await api('/api/players/import-nickname', 'POST', { accountId: '1', nickname: 'One' });
  const { entries } = await api('/api/draw/confirm', 'POST', [{ accountId: '1', shipId }]);
  const share = await api('/api/players/import-share', 'POST', { version: 1, members: [
    { accountId: '1', nickname: 'One', soldShipIds: [shipId] }, { accountId: '2', nickname: 'Two' },
  ] });
  assert.equal(share.status, 200);
  assert.deepEqual(share.players[0].soldShipIds, [shipId]);
  assert.equal(share.players[0].roundCounter, 1);
  assert.equal(share.failures[0].nickname, 'Two');
  assert.deepEqual((await api('/api/bootstrap')).history, entries);
});
