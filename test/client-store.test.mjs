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
  assert.ok(Object.values(players[0].shipStats).some(stats => stats.pvpBattles && stats.wins && stats.damage && stats.frags));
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
    return { portShipIds: [a, b, c], shipBattles: { [a]: 123 },
      shipStats: { [a]: { pvpBattles: 100, wins: 52, damage: 5100000, frags: 78, survived: 30 } } };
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
  assert.equal(first.shipStats[a].wins, 52);
  assert.deepEqual(second.shipStats, first.shipStats);
  assert.deepEqual(third.portShipIds, []);
  assert.deepEqual(result.failures, [{ nickname: '隐藏战绩', message: '隐藏公开战绩' }]);
});

test('浏览器混编重抽、胜负切换、穿透缓存核对、备份与整局撤销', async t => {
  const storage = installStorage(t);
  const ten = demoCatalog.find(ship => ship.tier === 10 && ship.type === 'Battleship').shipId;
  const star = demoCatalog.find(ship => ship.tier === 11 && ship.type === 'Cruiser').shipId;
  const base = { pvpBattles: 10, wins: 5, damage: 480000, frags: 8, survived: 3 };
  let latest = base;
  const calls = [];
  const request = async path => {
    if (path === '/demo-ships.json') return demoCatalog;
    calls.push(path);
    const id = new URL(path, 'https://picker.pages.dev').searchParams.get('accountId');
    const stats = id === '1' ? { [ten]: latest, [star]: base } : { [ten]: base };
    return { portShipIds: Object.keys(stats).map(Number), shipBattles: { [ten]: stats[ten].pvpBattles + 3 }, shipStats: stats };
  };
  const { api } = createClientStore(config, request);
  await api('/api/players/demo', 'POST');
  const members = ['1', '2'].map(accountId => ({ accountId }));
  for (const member of members) {
    const { player } = await api('/api/players/import-nickname', 'POST', { ...member, nickname: 'Player' + member.accountId });
    assert.deepEqual(player.shipStats[ten], base);
  }
  const picks = members.map(member => ({ ...member, shipId: ten }));
  const lineup = await api('/api/draw/division', 'POST', {
    members, filters: { tiers: [10, 11] }, rerollMemberId: '1', lockedTier: '10-11', lockedPicks: picks,
  });
  assert.deepEqual(lineup.tiers, [10, 11]);
  assert.equal(lineup.pick.ship.shipId, star);

  const solo = (await api('/api/draw/confirm', 'POST', [picks[0]])).entries[0];
  const input = { picks, mode: 'division', tier: lineup.tier };
  const { entries } = await api('/api/draw/confirm', 'POST', input);
  const [first, second] = entries;
  assert.equal(first.groupId, second.groupId);
  assert.deepEqual(first.statsSnapshot, { pvpBattles: 10, wins: 5, damage: 480000 });
  const patch = (entry, result, applyGroup) => api(`/api/history/${entry.entryId}`, 'PATCH', { result, applyGroup });
  assert.deepEqual((await patch(solo, 'win')).entries.map(entry => entry.result), ['win']);
  await patch(solo, null);
  assert.deepEqual((await patch(first, 'loss', true)).entries.map(entry => entry.result), ['loss', 'loss']);
  assert.deepEqual((await patch(first, null, true)).entries.map(entry => entry.result), [null, null]);
  await assert.rejects(patch(first, 'draw'), /胜负/);

  const refresh = () => api('/api/players/1/refresh?reconcile=1', 'POST');
  assert.equal((await refresh()).reconciledCount, 0);
  latest = { ...base, pvpBattles: 11, wins: 6, damage: 588000 };
  const updated = await refresh();
  assert.equal(updated.reconciledCount, 1);
  assert.equal(calls.at(-1), '/api/wg/player-ships?accountId=1&refresh=1');
  assert.equal(updated.player.shipBattles[ten], 14);
  assert.deepEqual(updated.player.shipStats[ten], latest);
  assert.equal((await refresh()).reconciledCount, 0);
  const backup = await api('/api/export');
  assert.deepEqual(backup.history.map(entry => [entry.result, entry.battleDamage]), [['win', 108000], ['win', null], [null, null]]);
  assert.equal(backup.history[0].tier, '10-11');
  assert.deepEqual(JSON.parse(storage.get(stateKey)).players.find(player => player.accountId === '1').shipStats[ten], latest);

  const invalid = structuredClone(backup);
  invalid.history[0].battleDamage = -1;
  await assert.rejects(api('/api/import', 'POST', invalid), /出击战绩/);
  assert.deepEqual((await api('/api/export')).history, backup.history);
  await api('/api/import', 'POST', backup);
  assert.deepEqual((await api('/api/export')).history.map(({ entryId, ...entry }) => entry),
    backup.history.map(({ entryId, ...entry }) => entry));
  const { players } = await api(`/api/history/group/${first.groupId}`, 'DELETE');
  assert.deepEqual(players.map(player => [player.accountId, player.roundCounter, player.drawCounts[ten]?.recentCount]),
    [['1', 1, 1], ['2', 0, undefined]]);
  assert.deepEqual((await api('/api/bootstrap')).history.map(entry => [entry.mode, entry.result]), [['solo', null]]);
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
