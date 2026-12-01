import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClientStore } from '../public/client-store.js';
import { decodeShare, encodeShare } from '../public/share.js';
import demoCatalog from '../public/demo-ships.json' with { type: 'json' };

const config = { realm: 'asia', hasAppId: true };
const stateKey = 'wows-ship-picker:v1';
const catalogKey = 'wows-ship-picker:catalog:v1';
const [a, b, c] = demoCatalog.filter(ship => ship.tier === 8).map(ship => ship.shipId);

function installStorage(t, set = () => {}) {
  const entries = new Map();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => entries.get(key) ?? null,
    setItem(key, value) { set(key); entries.set(key, value); },
    removeItem: key => entries.delete(key),
  } });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete globalThis.localStorage;
  });
  return entries;
}

test('浏览器抽取、同级重抽、原子确认与并发重试、撤销、备份和示例移除', async t => {
  const stored = installStorage(t);
  const request = async path => {
    assert.equal(path, '/demo-ships.json');
    return demoCatalog;
  };
  const { api } = createClientStore({ ...config, hasAppId: false }, request);
  const { players } = await api('/api/players/demo', 'POST');
  const members = players.map(({ accountId }) => ({ accountId }));
  const filters = { tiers: [8] };
  const solo = await api('/api/draw/solo', 'POST', { ...members[0], filters });
  assert.equal(solo.pick.ship.tier, 8);

  const lineup = await api('/api/draw/division', 'POST', { members, filters });
  const picks = lineup.picks.map(pick => ({ accountId: pick.accountId, shipId: pick.ship.shipId }));
  const reroll = await api('/api/draw/division', 'POST', {
    members, filters, rerollMemberId: members[0].accountId, lockedTier: lineup.tier, lockedPicks: picks,
  });
  assert.equal(reroll.tier, 8);
  assert.equal(reroll.pick.accountId, members[0].accountId);
  const snapshot = stored.get(stateKey);
  await assert.rejects(api('/api/draw/confirm', 'POST', [picks[0], { ...picks[1], shipId: 1 }]), /不可用/);
  assert.equal(stored.get(stateKey), snapshot);
  const confirmation = { picks, requestId: 'test-confirm-once-0001' };
  const [first, second] = await Promise.all([
    api('/api/draw/confirm', 'POST', confirmation), api('/api/draw/confirm', 'POST', confirmation),
  ]);
  assert.deepEqual(first.entries, second.entries);
  const otherTab = createClientStore(config, request).api;
  assert.ok((await otherTab('/api/bootstrap')).players.every(player => player.roundCounter === 1));
  const [entry] = first.entries;
  assert.equal((await api(`/api/history/${entry.entryId}`, 'DELETE')).player.roundCounter, 0);
  await api(`/api/players/${entry.accountId}/ships`, 'PATCH', { action: 'blacklist_add', shipId: entry.shipId });
  const backup = await api('/api/export');
  await api('/api/players/demo', 'DELETE');
  assert.equal((await api('/api/bootstrap')).players.length, 0);
  assert.equal((await api('/api/import', 'POST', backup)).imported, 2);
  assert.deepEqual((await api('/api/bootstrap')).players[0].blacklistIds, [entry.shipId]);
  assert.equal((await api(`/api/players/${picks[1].accountId}/reset-weights`, 'POST')).player.roundCounter, 0);
});

test('分享码压缩和 UTF-8 兜底，仅分享限定字段，合并时保留出击记录', async t => {
  installStorage(t);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'CompressionStream');
  t.after(() => Object.defineProperty(globalThis, 'CompressionStream', original));
  const members = [
    { accountId: '1', nickname: '小英', soldShipIds: [b], blacklistIds: [c], manualAddIds: [a], portShipIds: [1, 2], accessToken: 'omit-me' },
    { accountId: '2', nickname: '刘总' },
    { accountId: '3', nickname: '隐藏战绩' },
  ];
  const compressed = await encodeShare(members);
  assert.match(compressed, /^d\./);
  const payload = await decodeShare(compressed);
  assert.deepEqual(payload.members[0], { accountId: '1', nickname: '小英', soldShipIds: [b], blacklistIds: [c], manualAddIds: [a] });
  Object.defineProperty(globalThis, 'CompressionStream', { configurable: true, value: undefined });
  const fallback = await encodeShare(members);
  assert.match(fallback, /^u\./);
  assert.deepEqual(await decodeShare(fallback), payload);
  await assert.rejects(decodeShare('d.invalid'), /分享码/);

  let queries = [];
  let active = 0;
  let peak = 0;
  const { api } = createClientStore(config, async (path, method = 'GET') => {
    assert.equal(method, 'GET');
    if (path === '/demo-ships.json') return demoCatalog;
    const id = /^\/api\/wg\/player-ships\?accountId=(\d+)$/.exec(path)?.[1];
    assert.ok(id);
    queries.push(id);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (id === '3') throw new Error('隐藏公开战绩');
    return { portShipIds: [a, b, c], shipBattles: { [a]: 123 } };
  });
  await api('/api/players/import-nickname', 'POST', { accountId: '1', nickname: '小英' });
  await api('/api/players/demo', 'POST');
  await api('/api/draw/confirm', 'POST', [{ accountId: '1', shipId: a }]);
  await api('/api/players/1/ships', 'PATCH', { action: 'blacklist_add', shipId: b });
  queries = [];
  const result = await api('/api/players/import-share', 'POST', payload);
  assert.deepEqual(queries, ['1', '2', '3']);
  assert.equal(peak, 3);
  const [first, second, third] = result.players;
  assert.deepEqual(first.blacklistIds, [b, c]);
  assert.deepEqual(first.soldShipIds, [b]);
  assert.deepEqual(first.manualAddIds, [a]);
  assert.equal(first.roundCounter, 1);
  assert.deepEqual(first.drawCounts[a], { recentCount: 1, lastRound: 1 });
  assert.equal((await api('/api/bootstrap')).history.length, 1);
  assert.deepEqual(second.portShipIds, [a, b, c]);
  assert.deepEqual(third.portShipIds, []);
  assert.deepEqual(result.failures, [{ nickname: '隐藏战绩', message: '隐藏公开战绩' }]);
});

test('浏览器百科使用独立 24 小时缓存，刷新绕过旧缓存且配额不足时保留内存副本', async t => {
  const entries = installStorage(t, key => {
    if (key === catalogKey) throw new DOMException('Quota', 'QuotaExceededError');
  });
  const expired = new Date(Date.now() - 24 * 60 * 60 * 1000 - 1000).toISOString();
  const live = { ...demoCatalog[0], name: '线上百科' };
  entries.set(catalogKey, JSON.stringify({ realm: 'asia', updatedAt: expired, ships: [demoCatalog[0]] }));
  const calls = [];
  const { api } = createClientStore(config, async path => {
    if (path === '/demo-ships.json') return demoCatalog;
    calls.push(path);
    return { shipCount: 1, updatedAt: new Date().toISOString(), ships: [live] };
  });
  assert.equal((await api('/api/encyclopedia')).ships[0].name, live.name);
  assert.equal((await api('/api/encyclopedia')).ships[0].name, live.name);
  await api('/api/encyclopedia/refresh', 'POST');
  assert.deepEqual(calls, ['/api/encyclopedia', '/api/encyclopedia?refresh=1']);
  assert.equal(JSON.parse(entries.get(catalogKey)).updatedAt, expired);
  assert.equal(entries.has(stateKey), false);
});
