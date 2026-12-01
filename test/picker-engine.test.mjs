import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPool, classifyShip, commonTiers, drawDivision, drawSolo, getShipWeight, preferencesFor,
} from '../src/picker-engine.mjs';
import { normalizeShip } from '../src/wg-api.mjs';

function ship(shipId, fields = {}) {
  return { shipId, tier: 8, type: 'Cruiser', nation: 'usa', category: 'techtree', ...fields };
}

function player(accountId, portShipIds, fields = {}) {
  return { accountId, portShipIds, ...fields };
}

function member(id, ships, types) {
  return { player: player(id, ships), types };
}

const first = () => 0;

test('四维筛选、港口与手动添加的并集，以及黑名单和卖出排除', () => {
  const catalog = [
    ship(1), ship(2, { tier: 9 }), ship(3, { type: 'Destroyer' }), ship(4, { nation: 'japan' }),
    ship(5, { category: 'special' }), ship(6, { isEventOrTest: true }), ship(7), ship(8), ship(9),
  ];
  const profile = player('a', [1, 2, 3, 4, 5, 6, 8, 9], { blacklistIds: [8], soldShipIds: [9], manualAddIds: [7, 1] });
  const filters = { tiers: [8], types: ['Cruiser'], nations: ['usa'], categories: ['techtree'] };
  const pool = buildPool(profile, catalog, filters);
  assert.equal(pool.portCount, 9);
  assert.deepEqual(pool.candidates.map(item => item.ship.shipId), [1, 7]);
  assert.deepEqual(pool.candidates.map(item => item.probability), [.5, .5]);
  assert.equal(buildPool(profile, catalog, { ...filters, types: [] }).candidateCount, 0);
  assert.equal(buildPool(profile, catalog, { ...filters, excludeEventShips: false }).candidateCount, 3);
  assert.equal(drawSolo(profile, catalog, filters, {}, first).pick.ship.shipId, 1);
});

test('银币、金币、特种与活动船识别', () => {
  assert.equal(classifyShip({}), 'techtree');
  assert.equal(classifyShip({ is_special: true }), 'special');
  assert.equal(classifyShip({ is_premium: true, is_special: true }), 'premium');
  for (const name of ['[训练船]', '［样本］', '港口租借', '海试测试', 'Rental ship']) {
    assert.equal(normalizeShip({ ship_id: 1, name }).isEventOrTest, true);
  }
  assert.equal(normalizeShip({ ship_id: 1, name: '德鲁伊' }).isEventOrTest, false);
});

test('三档降重、刚出击额外衰减、冷板凳倍率及保底', () => {
  const profile = player('a', [1, 2, 3], {
    roundCounter: 2, drawCounts: { 1: { recentCount: 2, lastRound: 2 }, 3: { recentCount: 100, lastRound: 1 } }, shipBattles: { 2: 15 },
  });
  for (const decayFactor of [.65, .4, .15]) {
    const prefs = preferencesFor({ decayFactor });
    assert.equal(getShipWeight(profile, 1, prefs, 1), decayFactor ** 2);
    assert.equal(getShipWeight(profile, 1, prefs, 2), Math.max(.01, decayFactor ** 2 * .15));
  }
  assert.equal(getShipWeight(profile, 3, preferencesFor(), 3), .01);
  assert.equal(getShipWeight(profile, 2, preferencesFor({ benchEnabled: true }), 2), 1.75);
  assert.equal(getShipWeight(profile, 1, preferencesFor({ decayEnabled: false, benchEnabled: true }), 2), 2.5);
  drawSolo(profile, [ship(1), ship(2)], {}, {}, first);
  assert.equal(profile.drawCounts[1].recentCount, 2);
});

test('分舰队共同等级考虑角色、成员覆盖与去重，抽取跳过无解分支', () => {
  const catalog = [ship(1, { type: 'AirCarrier' }), ship(2), ship(3, { tier: 9, type: 'AirCarrier' }),
    ship(4, { tier: 9, type: 'AirCarrier' }), ship(5, { tier: 10 }), ship(6, { tier: 11 })];
  const members = [member('a', [1, 2, 3, 5, 6]), member('b', [1, 4, 5], ['AirCarrier'])];
  const rules = { maxCV: 1, noDuplicateShip: true };
  assert.deepEqual(commonTiers(members, catalog, {}, {}, rules), [8]);
  assert.deepEqual(commonTiers(members, catalog, { tiers: [9, 10] }, {}, rules), []);
  const result = drawDivision(members, catalog, {}, {}, rules, {}, first);
  assert.equal(result.tier, 8);
  assert.deepEqual(result.picks.map(pick => pick.ship.shipId), [2, 1]);
  assert.equal(result.picks[0].probability, 1);
  const same = [member('a', [5]), member('b', [5])];
  assert.deepEqual(commonTiers(same, catalog, {}, {}, rules), []);
  assert.deepEqual(commonTiers(same, catalog), [10]);
});

test('潜艇上限及五人阵容', () => {
  const catalog = [ship(1, { type: 'Submarine' }), ship(2, { type: 'Submarine' }), ship(3), ship(4), ship(5)];
  const members = catalog.map(({ shipId }) => member(String(shipId), [shipId]));
  assert.deepEqual(commonTiers(members, catalog), []);
  assert.deepEqual(commonTiers(members, catalog, {}, {}, { maxSS: 2, noDuplicateShip: true }), [8]);
  assert.equal(drawDivision(members, catalog, {}, {}, { maxSS: 2 }, {}, first).picks.length, 5);
});

test('单成员重抽保持等级和其他成员锁定舰船，并能避开上一艘', () => {
  const catalog = [ship(1), ship(2), ship(3), ship(4, { type: 'AirCarrier' }), ship(5, { tier: 9 }), ship(6, { type: 'AirCarrier' })];
  const members = [member('a', [1, 2, 3, 4, 5]), member('b', [1]), member('c', [6])];
  const base = { rerollMemberId: 'a', lockedTier: 8, lockedPicks: [
    { accountId: 'a', shipId: 2 }, { accountId: 'b', shipId: 1 }, { accountId: 'c', shipId: 6 },
  ] };
  const rules = { noDuplicateShip: true, maxCV: 1 };
  const result = drawDivision(members, catalog, {}, {}, rules, base, first);
  assert.equal(result.tier, 8);
  assert.equal(result.pick.ship.shipId, 3);
  assert.equal(result.pick.candidateCount, 1);
  assert.deepEqual(result.picks.map(pick => pick.accountId), ['a']);
  const invalid = drawDivision(members, catalog, {}, {}, rules, { ...base, lockedPicks: base.lockedPicks.slice(0, 2) }, first);
  assert.match(invalid.message, /锁定/);
});
