export const TIERS = Object.freeze(Array.from({ length: 11 }, (_, i) => i + 1));
export const ROMAN = Object.freeze(['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', '★']);
export const MIXED_TIER = '10-11';

export function formatTier(tier, separator = ' / ') {
  return tier === MIXED_TIER ? [ROMAN[10], ROMAN[11]].join(separator) : ROMAN[tier] ?? '–';
}
export const TYPES = Object.freeze({
  Destroyer: '驱逐舰', Cruiser: '巡洋舰', Battleship: '战列舰', AirCarrier: '航空母舰', Submarine: '潜艇',
});
export const NATIONS = Object.freeze({
  usa: '美国', japan: '日本', ussr: '苏联', germany: '德国', uk: '英国', france: '法国',
  italy: '意大利', pan_asia: '泛亚', europe: '欧洲', netherlands: '荷兰', pan_america: '泛美',
  commonwealth: '英联邦', spain: '西班牙',
});
export const CATEGORIES = Object.freeze({ techtree: '银币船', premium: '金币船', special: '特种船' });
export const DEFAULT_PREFERENCES = Object.freeze({
  decayEnabled: true, decayFactor: 0.4, benchEnabled: false, excludeEventShips: true,
});

export function preferencesFor(input = {}) {
  return {
    decayEnabled: typeof input.decayEnabled === 'boolean' ? input.decayEnabled : DEFAULT_PREFERENCES.decayEnabled,
    decayFactor: [0.65, 0.4, 0.15].includes(input.decayFactor) ? input.decayFactor : DEFAULT_PREFERENCES.decayFactor,
    benchEnabled: typeof input.benchEnabled === 'boolean' ? input.benchEnabled : DEFAULT_PREFERENCES.benchEnabled,
    excludeEventShips: typeof input.excludeEventShips === 'boolean' ? input.excludeEventShips : DEFAULT_PREFERENCES.excludeEventShips,
  };
}

export function classifyShip({ is_premium, is_special }) {
  return is_premium ? 'premium' : is_special ? 'special' : 'techtree';
}

export function shipIdsFor(player) {
  return new Set([...(player.portShipIds ?? []), ...(player.manualAddIds ?? [])].map(String));
}

export function filterCandidates(player, catalog, filters = {}) {
  const ids = shipIdsFor(player);
  const excluded = new Set([...(player.soldShipIds ?? []), ...(player.blacklistIds ?? [])].map(String));
  const excludeEvent = filters.excludeEventShips ?? DEFAULT_PREFERENCES.excludeEventShips;
  return catalog.filter(ship =>
    ids.has(String(ship.shipId)) && !excluded.has(String(ship.shipId)) &&
    (!excludeEvent || !ship.isEventOrTest) &&
    (filters.tiers == null || filters.tiers.includes(ship.tier)) &&
    (filters.types == null || filters.types.includes(ship.type)) &&
    (filters.nations == null || filters.nations.includes(ship.nation)) &&
    (filters.categories == null || filters.categories.includes(ship.category))
  );
}

export function decayMultiplier(player, shipId, preferences, candidateCount) {
  if (!preferences.decayEnabled) return 1;
  const draw = player.drawCounts?.[shipId];
  const justPlayed = draw?.recentCount > 0 && draw.lastRound === player.roundCounter;
  return preferences.decayFactor ** (draw?.recentCount ?? 0) * (justPlayed && candidateCount > 1 ? 0.15 : 1);
}

export function getShipWeight(player, shipId, preferences, candidateCount) {
  const battles = player.shipBattles?.[shipId] ?? 0;
  const bench = preferences.benchEnabled ? 1 + 1.5 / (1 + battles / 15) : 1;
  return Math.max(0.01, decayMultiplier(player, shipId, preferences, candidateCount) * bench);
}

function describeCandidates(ships, player, preferences) {
  const entries = ships.map(ship => ({
    ship,
    weight: getShipWeight(player, ship.shipId, preferences, ships.length),
    recentCount: player.drawCounts?.[ship.shipId]?.recentCount ?? 0,
    battles: player.shipBattles?.[ship.shipId] ?? 0,
  }));
  const totalWeight = entries.reduce((sum, entry) => sum + entry.weight, 0);
  return entries.map(entry => ({ ...entry, probability: entry.weight / totalWeight }));
}

export function buildPool(player, catalog, filters = {}, inputPreferences = {}) {
  const preferences = preferencesFor(inputPreferences);
  const candidates = describeCandidates(filterCandidates(player, catalog, {
    excludeEventShips: preferences.excludeEventShips, ...filters,
  }), player, preferences);
  return { candidates, candidateCount: candidates.length, portCount: shipIdsFor(player).size };
}

function weightedPick(entries, rng) {
  let roll = rng();
  for (const entry of entries) {
    roll -= entry.probability;
    if (roll < 0) return entry;
  }
  return entries.at(-1);
}

export function drawSolo(player, catalog, filters, preferences, rng = Math.random) {
  const pool = buildPool(player, catalog, filters, preferences);
  return { ...pool, pick: weightedPick(pool.candidates, rng) ?? null };
}

export function divisionRules(input = {}) {
  return {
    maxCV: input.maxCV === null ? Infinity : Number.isInteger(input.maxCV) && input.maxCV >= 0 ? input.maxCV : 1,
    maxSS: input.maxSS === null ? Infinity : Number.isInteger(input.maxSS) && input.maxSS >= 0 ? input.maxSS : 1,
    noDuplicateShip: input.noDuplicateShip === true,
    mixTenAndSuper: input.mixTenAndSuper !== false,
  };
}

function fits(ship, picks, rules) {
  if (rules.noDuplicateShip && picks.some(other => other.shipId === ship.shipId)) return false;
  if (ship.type === 'AirCarrier') return picks.filter(other => other.type === ship.type).length < rules.maxCV;
  if (ship.type === 'Submarine') return picks.filter(other => other.type === ship.type).length < rules.maxSS;
  return true;
}

function canComplete(groups, picks, rules) {
  if (groups.length === 0) return true;
  const options = groups.map(group => group.ships.filter(ship => fits(ship, picks, rules)));
  if (options.some(ships => ships.length === 0)) return false;
  const next = options.reduce((best, ships, index) => ships.length < options[best].length ? index : best, 0);
  const remaining = groups.filter((_, index) => index !== next);
  // Without unique ship IDs, only the allocation of carrier and submarine slots affects feasibility.
  const checked = new Set();
  return options[next].some(ship => {
    const key = rules.noDuplicateShip ? ship.shipId
      : ['AirCarrier', 'Submarine'].includes(ship.type) ? ship.type : 'surface';
    if (checked.has(key)) return false;
    checked.add(key);
    return canComplete(remaining, [...picks, ship], rules);
  });
}

function makeDivisionPlan(members, catalog, filters, inputPreferences, inputRules) {
  const preferences = preferencesFor(inputPreferences);
  const rules = divisionRules(inputRules);
  const { tiers = TIERS, ...shared } = filters;
  const pools = members.map(({ player, types }) => ({
    player,
    ships: filterCandidates(player, catalog, {
      excludeEventShips: preferences.excludeEventShips, ...shared,
      ...(types == null ? {} : { types }),
    }),
  }));
  const groupsByTier = new Map();
  const allowed = TIERS.filter(value => tiers == null || tiers.includes(value));
  const mix = rules.mixTenAndSuper && allowed.includes(10) && allowed.includes(11);
  const ranges = mix ? [...allowed.filter(tier => tier < 10).map(tier => [tier]), [10, 11]] : allowed.map(tier => [tier]);
  let jointTier;
  for (const range of ranges) {
    const groups = pools.map(group => ({ ...group, ships: group.ships.filter(ship => range.includes(ship.tier)) }));
    if (!canComplete(groups, [], rules)) continue;
    const available = range.filter(tier => groups.some(group => group.ships.some(ship => ship.tier === tier)));
    const tier = available.length === 2 ? MIXED_TIER : available[0];
    if (range.length === 2) jointTier = tier;
    groupsByTier.set(tier, { groups, tiers: available });
  }
  return { groupsByTier, jointTier, preferences, rules };
}

export function commonTiers(members, catalog, filters = {}, preferences, rules) {
  if (members.length < 2 || members.length > 5) return [];
  return [...makeDivisionPlan(members, catalog, filters, preferences, rules).groupsByTier.keys()];
}

function pickFor(group, eligible, preferences, rng) {
  const candidates = describeCandidates(eligible, group.player, preferences);
  return {
    accountId: group.player.accountId, candidateCount: candidates.length,
    ...weightedPick(candidates, rng), candidates,
  };
}

export function drawDivision(members, catalog, filters = {}, preferences, inputRules, options = {}, rng = Math.random) {
  if (members.length < 2 || members.length > 5) return { availableCommonTiers: [], message: '请选择 2–5 位不同的队友' };
  const plan = makeDivisionPlan(members, catalog, filters, preferences, inputRules);
  const availableCommonTiers = [...plan.groupsByTier.keys()];
  const response = { availableCommonTiers };
  if (!availableCommonTiers.length) return { ...response, message: '当前编组和规则下没有可共抽的等级' };
  const reroll = options.rerollMemberId != null;
  const lockedTier = options.lockedTier === MIXED_TIER ? plan.jointTier : options.lockedTier;
  const tier = reroll ? lockedTier : availableCommonTiers[Math.floor(rng() * availableCommonTiers.length)];
  const range = plan.groupsByTier.get(tier);
  if (!range) return { ...response, message: '原阵容的等级已不符合当前筛选，请全队重抽' };
  const { groups, tiers } = range;
  const { rules } = plan;

  if (reroll) {
    const group = groups.find(item => String(item.player.accountId) === String(options.rerollMemberId));
    const locks = options.lockedPicks ?? [];
    const lockedByMember = new Map(locks.map(pick => [String(pick.accountId), pick.shipId]));
    const otherShips = [];
    if (!group || lockedByMember.size !== locks.length) return { ...response, message: '重抽成员或锁定阵容无效' };
    for (const other of groups.filter(item => item !== group)) {
      const locked = other.ships.find(ship => ship.shipId === lockedByMember.get(String(other.player.accountId)));
      if (!locked || !fits(locked, otherShips, rules)) return { ...response, message: '队友锁定的战舰已不符合当前条件，请全队重抽' };
      otherShips.push(locked);
    }
    const eligible = group.ships.filter(ship => fits(ship, otherShips, rules));
    if (!eligible.length) return { ...response, message: '这位队友在当前档位没有符合阵容规则的战舰' };
    const previous = lockedByMember.get(String(group.player.accountId));
    const alternatives = eligible.filter(ship => ship.shipId !== previous);
    const pick = pickFor(group, alternatives.length ? alternatives : eligible, plan.preferences, rng);
    return { ...response, tier, tiers, pick, picks: [pick] };
  }

  const picks = [];
  const assigned = [];
  for (const [index, group] of groups.entries()) {
    const remaining = groups.slice(index + 1);
    const eligible = group.ships.filter(ship =>
      fits(ship, assigned, rules) && canComplete(remaining, [...assigned, ship], rules)
    );
    const pick = pickFor(group, eligible, plan.preferences, rng);
    picks.push(pick);
    assigned.push(pick.ship);
  }
  return { ...response, tier, tiers, picks };
}
