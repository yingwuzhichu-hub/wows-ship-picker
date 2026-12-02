import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequestGet as health } from '../functions/api/health.js';
import { onRequestGet as encyclopedia } from '../functions/api/encyclopedia.js';
import { onRequestGet as search } from '../functions/api/wg/search-player.js';
import { onRequestGet as playerShips } from '../functions/api/wg/player-ships.js';
import { normalizeShip } from '../src/wg-api.mjs';

const APP = { WG_APP_ID: 'test-app-id' };

function setup(t, upstream, withCache = true) {
  const calls = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const entries = new Map();
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: withCache ? { default: {
    async match(key) { return entries.get(key)?.clone(); },
    async put(key, response) { entries.set(key, response); },
  } } : undefined });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'caches', original);
    else delete globalThis.caches;
  });
  t.mock.method(globalThis, 'fetch', async input => {
    const url = input instanceof URL ? input : new URL(String(input));
    calls.push(url);
    assert.equal(url.searchParams.get('application_id'), APP.WG_APP_ID);
    return upstream(url);
  });

  async function run(handler, path, env = APP) {
    const pending = [];
    const response = await handler({
      request: new Request(`https://picker.pages.dev/api/${path}`),
      env, waitUntil: promise => pending.push(promise),
    });
    await Promise.all(pending);
    return { status: response.status, cache: response.headers.get('Cache-Control'), body: await response.json() };
  }
  return { calls, run, entries };
}

test('Pages 健康检查、区服和缺少应用配置的错误', async t => {
  const { calls, run } = setup(t, () => assert.fail('意外请求 WG'));
  assert.deepEqual((await run(health, 'health', {})).body, { ok: true, mode: 'cloudflare', realm: 'asia', hasAppId: false });
  assert.deepEqual((await run(health, 'health', { ...APP, WG_REALM: 'NA' })).body,
    { ok: true, mode: 'cloudflare', realm: 'na', hasAppId: true });
  assert.equal((await run(health, 'health', { ...APP, WG_REALM: 'constructor' })).status, 503);
  assert.deepEqual(await run(encyclopedia, 'encyclopedia', {}), {
    status: 503, cache: 'no-store', body: { ok: false, message: '请在 Cloudflare Pages 环境变量中配置 WG_APP_ID' },
  });
  assert.equal(calls.length, 0);
});

test('Pages 百科并发分页、复用归一化规则、边缘缓存与手动刷新', async t => {
  let active = 0;
  let peak = 0;
  let revision = 0;
  const rows = Array.from({ length: 7 }, (_, index) => ({
    ship_id: 100 + index, name: index === 1 ? '［测试］' : `战舰 ${index}`, tier: 8, type: 'Cruiser', nation: 'japan',
    is_premium: index === 2, is_special: index === 3, images: {},
  }));
  const { calls, run } = setup(t, async url => {
    assert.equal(url.pathname, '/wows/encyclopedia/ships/');
    assert.equal(url.searchParams.get('fields'), 'ship_id,name,tier,type,nation,is_premium,is_special,images');
    assert.equal(url.searchParams.get('language'), 'zh-cn');
    const page = Number(url.searchParams.get('page_no'));
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    const row = { ...rows[page - 1] };
    if (revision && page === 1) row.name = '已更新';
    return Response.json({ status: 'ok', meta: { page_total: rows.length }, data: { [row.ship_id]: row } });
  });
  const first = await run(encyclopedia, 'encyclopedia');
  assert.equal(peak, 4);
  assert.equal(calls.length, 7);
  assert.equal(first.cache, 'public, max-age=86400');
  assert.deepEqual(first.body.ships, rows.map(normalizeShip));
  assert.equal(first.body.shipCount, 7);
  assert.equal(first.body.refreshing, false);
  assert.equal(first.body.error, null);
  assert.ok(Number.isFinite(Date.parse(first.body.updatedAt)));
  assert.deepEqual(await run(encyclopedia, 'encyclopedia?ignored=1'), first);
  revision++;
  const fresh = await run(encyclopedia, 'encyclopedia?refresh=1');
  assert.equal(fresh.body.ships[0].name, '已更新');
  assert.deepEqual(await run(encyclopedia, 'encyclopedia'), fresh);
  assert.equal(calls.length, 14);
});

test('Pages 昵称严格校验、按区服代理并缓存 60 秒', async t => {
  const { calls, run } = setup(t, url => {
    assert.equal(url.pathname, '/wows/account/list/');
    assert.equal(url.searchParams.get('search'), 'Alpha_1');
    return Response.json({ status: 'ok', data: [{ account_id: 42, nickname: 'Alpha_1' }] });
  });
  for (const q of ['', 'ab', ' abc', 'abc\n', '小英', 'A'.repeat(25)]) {
    assert.equal((await run(search, `wg/search-player?q=${encodeURIComponent(q)}`)).status, 400);
  }
  assert.equal(calls.length, 0);
  const env = { ...APP, WG_REALM: 'eu' };
  const first = await run(search, 'wg/search-player?q=Alpha_1', env);
  assert.deepEqual(first, { status: 200, cache: 'public, max-age=60', body: { ok: true, players: [{ accountId: '42', nickname: 'Alpha_1' }] } });
  assert.deepEqual(await run(search, 'wg/search-player?q=alpha_1', env), first);
  assert.equal(calls.length, 1);
  await run(search, 'wg/search-player?q=Alpha_1', { ...APP, WG_REALM: 'na' });
  assert.deepEqual(calls.map(url => url.host), ['api.worldofwarships.eu', 'api.worldofwarships.com']);
});

test('Pages 船池返回随机战绩、版本化缓存和强制刷新，两种隐藏战绩返回 422', async t => {
  let wins = 5;
  const { run, calls, entries } = setup(t, url => {
    assert.equal(url.pathname, '/wows/ships/stats/');
    assert.equal(url.searchParams.get('fields'), 'ship_id,pvp.battles,pvp.wins,pvp.damage_dealt,pvp.frags,pvp.survived_battles,pve.battles');
    assert.equal(url.searchParams.get('extra'), 'pve');
    const id = url.searchParams.get('account_id');
    if (id === '2') return Response.json({ status: 'ok', data: { 2: null } });
    if (id === '3') return Response.json({ status: 'ok', meta: { hidden: [3] }, data: { 3: [] } });
    return Response.json({ status: 'ok', data: { 1: [
      { ship_id: 100, pvp: { battles: 9, wins, damage_dealt: 550000, frags: 12, survived_battles: 4 }, pve: { battles: 3 } },
      { ship_id: 200, pvp: { wins: -1, damage_dealt: 1.5, frags: '2' } }, { ship_id: -1 },
    ] } });
  });
  for (const id of ['demo-xiaoying', '+1', '1234567890123456']) {
    assert.equal((await run(playerShips, `wg/player-ships?accountId=${encodeURIComponent(id)}`)).status, 400);
  }
  const path = 'wg/player-ships?accountId=1';
  entries.set(`https://picker.pages.dev/api/${path}&realm=asia`, Response.json({ ok: true, portShipIds: [999] }));
  const result = await run(playerShips, path);
  assert.deepEqual(result, { status: 200, cache: 'public, max-age=300', body: {
    ok: true, portShipIds: [100, 200], shipBattles: { 100: 12, 200: 0 },
    shipStats: {
      100: { pvpBattles: 9, wins: 5, damage: 550000, frags: 12, survived: 4 },
      200: { pvpBattles: 0, wins: 0, damage: 0, frags: 0, survived: 0 },
    },
  } });
  wins++;
  assert.deepEqual(await run(playerShips, path), result);
  const fresh = await run(playerShips, `${path}&refresh=1`);
  assert.equal(fresh.body.shipStats[100].wins, 6);
  assert.deepEqual(await run(playerShips, path), fresh);
  for (const id of ['2', '3', '2']) {
    assert.deepEqual(await run(playerShips, `wg/player-ships?accountId=${id}`), {
      status: 422, cache: 'no-store',
      body: { ok: false, message: '该玩家在 WG 官网隐藏了公开战绩，无法通过昵称直接读取船池' },
    });
  }
  assert.equal(calls.length, 5);
});

test('Pages 无 Edge Cache 仍可查询，WG 错误脱敏且不缓存', async t => {
  const { run } = setup(t, url => {
    if (url.pathname === '/wows/account/list/') return Response.json({ status: 'ok', data: [] });
    return Response.json({ status: 'error', error: { message: 'INVALID_APPLICATION_ID', value: APP.WG_APP_ID } });
  }, false);
  assert.deepEqual((await run(search, 'wg/search-player?q=Alice')).body, { ok: true, players: [] });
  const failure = await run(encyclopedia, 'encyclopedia');
  assert.equal(failure.status, 502);
  assert.equal(failure.cache, 'no-store');
  assert.match(failure.body.message, /WG_APP_ID/);
  assert.ok(!JSON.stringify(failure).includes(APP.WG_APP_ID));
});
