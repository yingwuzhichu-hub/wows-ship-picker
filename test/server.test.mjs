import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { createWgClient, HIDDEN_STATS, WgError } from '../src/wg-api.mjs';
import demoCatalog from '../public/demo-ships.json' with { type: 'json' };

async function setup(t, overrides = {}, fetchImpl) {
  const dataDir = await mkdtemp(join(tmpdir(), 'wows-picker-test-'));
  const app = await createApp({
    root: new URL('../', import.meta.url), dataDir, realm: 'asia', appId: 'mock-app-id',
  }, {
    encyclopedia: async () => { throw new WgError('离线', 502); },
    loginUrl: callback => 'https://api.worldoftanks.asia/wot/auth/login/?' + new URLSearchParams({ redirect_uri: callback }),
    ...overrides,
  }, fetchImpl);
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

const imageUrl = 'https://cdn.wargaming.net/wows/ships/test.WEBP';
const imagePath = rawUrl => `/api/ship-image?u=${encodeURIComponent(rawUrl)}`;
const imageBytes = Uint8Array.of(82, 73, 70, 70, 0, 255);

test('本地舰船图片代理拒绝白名单之外的 URL', async t => {
  const upstream = t.mock.fn(() => assert.fail('意外请求上游'));
  const { request } = await setup(t, {}, upstream);
  for (const path of [
    '/api/ship-image',
    ...[
      'https://cdn.wargaming.net.example.com/wows/test.webp',
      'http://cdn.wargaming.net/wows/test.webp',
      `${imageUrl}?source=test`,
      'https://cdn.wargaming.net:8443/wows/test.webp',
      'https://name@cdn.wargaming.net/wows/test.webp',
      'https://cdn.wargaming.net/wows/test.html',
      'https://cdn.wargaming.net/outside/../wows/test.webp',
      'https://cdn.wargaming.net/wows/%2e./test.webp',
    ].map(imagePath),
  ]) {
    const response = await request(path);
    assert.equal(response.status, 400, path);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal((await response.json()).ok, false);
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test('本地舰船图片代理返回原始图片和一天的缓存头', async t => {
  const upstream = t.mock.fn(async () => new Response(imageBytes, {
    headers: { 'Content-Type': 'image/webp', 'Set-Cookie': 'upstream=test' },
  }));
  const { request } = await setup(t, {}, upstream);
  const response = await request(imagePath(imageUrl), 'GET', undefined, {
    Cookie: 'session=test', Authorization: 'Bearer test',
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'image/webp');
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=86400');
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(response.headers.has('Set-Cookie'), false);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), imageBytes);
  assert.equal(upstream.mock.callCount(), 1);
  const [target, options] = upstream.mock.calls[0].arguments;
  assert.equal(String(target), imageUrl);
  assert.equal(options.redirect, 'manual');
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual([...new Headers(options.headers)], [['accept', 'image/*']]);
  const sharedModule = await request('/ship-image.mjs');
  assert.equal(sharedModule.status, 200);
  assert.match(sharedModule.headers.get('Content-Type'), /^text\/javascript\b/);
});

test('本地舰船图片代理将非图片和上游错误返回为不可缓存的 502', async t => {
  const responses = [
    () => Response.json({ error: 'wrong format' }),
    () => new Response(imageBytes, { status: 503, headers: { 'Content-Type': 'image/webp' } }),
    () => { throw new Error('upstream disconnected'); },
  ];
  const upstream = t.mock.fn(async () => responses.shift()());
  const { request } = await setup(t, {}, upstream);
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await request(imagePath(imageUrl));
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal((await response.json()).ok, false);
  }
  assert.equal(upstream.mock.callCount(), 3);
});

test('离线流程，确认的原子性、并发与重试，撤销、备份及示例移除', async t => {
  const { request, api, dataDir } = await setup(t);
  assert.equal((await request('/')).status, 200);
  assert.equal((await request('/.env')).status, 404);
  assert.equal((await api('/api/bootstrap')).encyclopedia.shipCount, 0);
  assert.equal((await api('/api/encyclopedia/refresh', 'POST')).status, 502);
  const catalog = await api('/api/encyclopedia');
  assert.equal(catalog.ships.length, 30);
  const { players } = await api('/api/players/demo', 'POST');
  assert.ok(Object.values(players[0].shipStats).some(stats => stats.pvpBattles && stats.wins && stats.damage && stats.frags));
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
      return { portShipIds: [shipId], shipBattles: { [shipId]: 7 },
        shipStats: { [shipId]: { pvpBattles: 4, wins: 3, damage: 170000, frags: 5, survived: 1 } } };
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
  const proxy = await api('/api/wg/player-ships?accountId=1');
  assert.deepEqual(proxy.portShipIds, [shipId]);
  assert.equal(proxy.shipStats[shipId].wins, 3);
  await assert.rejects(readFile(join(dataDir, 'store.json')), { code: 'ENOENT' });
  await api('/api/players/import-nickname', 'POST', { accountId: '1', nickname: 'One' });
  const { entries } = await api('/api/draw/confirm', 'POST', [{ accountId: '1', shipId }]);
  const share = await api('/api/players/import-share', 'POST', { version: 1, members: [
    { accountId: '1', nickname: 'One', soldShipIds: [shipId] }, { accountId: '2', nickname: 'Two' },
  ] });
  assert.equal(share.status, 200);
  assert.deepEqual(share.players[0].soldShipIds, [shipId]);
  assert.equal(share.players[0].roundCounter, 1);
  assert.deepEqual(share.players[0].shipStats, proxy.shipStats);
  assert.equal(share.failures[0].nickname, 'Two');
  assert.deepEqual((await api('/api/bootstrap')).history, entries);
});

test('精确港口使用授权读取单船随机战绩，并保持港口与出战船池独立', async () => {
  const client = createWgClient({ wgBaseUrl: 'https://wg.test', appId: 'mock-app-id' }, async url => {
    assert.equal(url.searchParams.get('access_token'), 'mock-test-token');
    assert.equal(url.searchParams.get('account_id'), '42');
    if (url.pathname === '/wows/account/info/') return Response.json({
      status: 'ok', data: { 42: { nickname: 'Port', private: { port: [1, 2, 1] } } },
    });
    assert.equal(url.pathname, '/wows/ships/stats/');
    return Response.json({ status: 'ok', data: { 42: [
      { ship_id: 3, pvp: { battles: 9, wins: 5, damage_dealt: 123000, frags: 4, survived_battles: 2 }, pve: { battles: 2 } },
    ] } });
  });
  assert.deepEqual(await client.exactPort('42', 'mock-test-token'), {
    nickname: 'Port', portShipIds: [1, 2], shipBattles: { 3: 11 },
    shipStats: { 3: { pvpBattles: 9, wins: 5, damage: 123000, frags: 4, survived: 2 } },
  });
});

test('本地混编、手动整局胜负、刷新核对与撤销后重建成员权重', async t => {
  const ten = demoCatalog.find(ship => ship.tier === 10 && ship.type === 'Battleship').shipId;
  const star = demoCatalog.find(ship => ship.tier === 11 && ship.type === 'Cruiser').shipId;
  const base = { pvpBattles: 12, wins: 6, damage: 450000, frags: 10, survived: 2 };
  let latest = base;
  const { api, dataDir } = await setup(t, {
    shipStats: async id => ({
      portShipIds: id === '1' ? [ten, star] : [ten],
      shipBattles: { [ten]: latest.pvpBattles + 3 },
      shipStats: id === '1' ? { [ten]: latest, [star]: base } : { [ten]: base },
    }),
  });
  const members = ['1', '2'];
  for (const id of members) {
    const { player } = await api('/api/players/import-nickname', 'POST', { accountId: id, nickname: 'Captain' + id });
    assert.deepEqual(player.shipStats[ten], base);
  }
  const picks = members.map(accountId => ({ accountId, shipId: ten }));
  const reroll = await api('/api/draw/division', 'POST', {
    members, filters: { tiers: [10, 11] }, rerollMemberId: '1', lockedTier: '10-11', lockedPicks: picks,
  });
  assert.equal(reroll.pick.ship.shipId, star);
  assert.deepEqual(reroll.tiers, [10, 11]);

  const { entries: [first, second] } = await api('/api/draw/confirm', 'POST', { picks, tier: reroll.tier });
  assert.equal(first.mode, 'division');
  assert.equal(first.result, null);
  assert.equal(first.groupId, second.groupId);
  const patch = (entry, result, applyGroup = false) => api(`/api/history/${entry.entryId}`, 'PATCH', { result, applyGroup });
  assert.deepEqual((await patch(first, 'win', true)).entries.map(entry => entry.result), ['win', 'win']);
  assert.deepEqual((await patch(first, null, true)).entries.map(entry => entry.result), [null, null]);
  assert.deepEqual((await patch(second, 'win')).entries.map(entry => entry.result), ['win']);
  assert.equal((await patch(first, 'draw')).status, 400);
  assert.equal((await patch(first, 'win', 'true')).status, 400);

  const refresh = () => api('/api/players/1/refresh?reconcile=1', 'POST');
  latest = { ...base, pvpBattles: 14, wins: 7 };
  assert.equal((await refresh()).reconciledCount, 0);
  latest = { ...base, pvpBattles: 13, wins: 8 };
  assert.equal((await refresh()).reconciledCount, 0);
  latest = { ...base, pvpBattles: 13, damage: 558000 };
  const synced = await refresh();
  assert.equal(synced.reconciledCount, 1);
  assert.deepEqual(synced.player.shipStats[ten], latest);
  assert.equal((await refresh()).reconciledCount, 0);
  const disk = JSON.parse(await readFile(join(dataDir, 'store.json'), 'utf8'));
  assert.deepEqual(disk.history.map(entry => [entry.result, entry.battleDamage]), [['loss', 108000], ['win', null]]);
  const { entries: [solo] } = await api('/api/draw/confirm', 'POST', [picks[0]]);
  assert.equal(solo.mode, 'solo');
  const undo = await api(`/api/history/group/${first.groupId}`, 'DELETE');
  assert.deepEqual(undo.players.map(player => [player.roundCounter, player.drawCounts[ten]?.recentCount]), [[2, 1], [0, undefined]]);
  assert.deepEqual((await api('/api/bootstrap')).history, [solo]);
  assert.equal((await api(`/api/history/group/${first.groupId}`, 'DELETE')).status, 404);
});

test('本地备份兼容旧版战绩空缺，拒绝无效新字段且保持已存状态', async t => {
  const { api } = await setup(t);
  const { shipId } = demoCatalog[0];
  const backup = {
    version: 1,
    players: [{ accountId: '1', nickname: 'Captain', syncMode: 'stats', shipBattles: { [shipId]: 13 } }],
    history: [{ accountId: '1', shipId, at: '2026-01-01T00:00:00.000Z', round: 1 }],
  };
  assert.equal((await api('/api/import', 'POST', backup)).imported, 1);
  const saved = await api('/api/export');
  assert.deepEqual(saved.players[0].shipStats, {});
  assert.equal(saved.players[0].shipBattles[shipId], 13);
  assert.equal(saved.history[0].mode, 'solo');
  assert.equal(saved.history[0].result, null);
  for (const fields of [{ result: 'draw' }, { mode: 'ranked' }, { groupId: 'group/wrong' }, { battleDamage: -1 }, { statsSnapshot: {} }]) {
    const invalid = { ...backup, history: [{ ...backup.history[0], ...fields }] };
    assert.equal((await api('/api/import', 'POST', invalid)).status, 400);
  }
  backup.players[0].shipStats = { [shipId]: { pvpBattles: 10, wins: -1, damage: 0, frags: 0, survived: 0 } };
  assert.equal((await api('/api/import', 'POST', backup)).status, 400);
  assert.deepEqual(await api('/api/export'), saved);
});
