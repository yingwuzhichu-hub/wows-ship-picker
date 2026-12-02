import {
  buildPool, CATEGORIES, commonTiers, decayMultiplier, DEFAULT_PREFERENCES,
  formatTier, MIXED_TIER, NATIONS, ROMAN, shipIdsFor, TIERS, TYPES,
} from './picker-engine.mjs';
import { createClientStore, requestJson } from './client-store.js';
import { decodeShare, encodeShare } from './share.js';
import { parseShipImageUrl } from './ship-image.mjs';

const $ = selector => document.querySelector(selector);
const typeKeys = Object.keys(TYPES);
const categoryKeys = Object.keys(CATEGORIES);
const modes = { port: '精确港口', stats: '公开战绩', demo: '离线示例' };
const viewTitles = {
  solo: ['SOLO SORTIE', '单人出击'],
  division: ['DIVISION SORTIE', '分舰队盲盒'],
  port: ['PORT ROSTER', '港口与黑名单'],
};
const silhouettes = {
  Destroyer: '<path fill="currentColor" d="M2 7 L22 12 L2 17 Z"/>',
  Cruiser: '<path fill="currentColor" d="M2 7H11.6L7.6 17H2ZM13.6 7H16.2L22 12L16.2 17H9.6Z"/>',
  Battleship: '<path fill="currentColor" d="M2 7H9.4L5.6 17H2ZM11.2 7H13.6L9.8 17H7.4ZM15.4 7H16.4L22 12L16.4 17H11.6Z"/>',
  AirCarrier: '<path fill="currentColor" d="M2 7H12.6V11.1H2ZM2 12.9H12.6V17H2ZM14.5 7H16.5L22 12L16.5 17H14.5Z"/>',
  Submarine: '<path fill="currentColor" d="M2 7H4.4V17H2ZM6.4 8.2L22 12L6.4 15.8Z"/>',
  Anchor: '<path d="M12 8v13M8 11h8M3 14c0 4 3 7 9 7s9-3 9-7m-18 0 3 2m15-2-3 2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="12" cy="5" r="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/>',
};
const defaultFilters = () => ({ tiers: null, types: null, nations: null, categories: null });
const state = {
  ready: false, config: {}, encyclopedia: {}, players: [], catalog: [], shipById: new Map(),
  preferences: { ...DEFAULT_PREFERENCES }, history: [], view: 'solo',
  active: null, portAccount: null, soloFilters: defaultFilters(), divisionFilters: defaultFilters(),
  selected: new Set(), memberTypes: new Map(), rosterInitialized: false, explicitTier: false,
  rules: { maxCV: 1, maxSS: 1, noDuplicateShip: false, mixTenAndSuper: true },
  soloPick: null, divisionPick: null, pendingDraw: null,
  portTab: 'all', portQuery: '', portTier: '', portType: '', portPage: 0,
};
let toastTimer;
let catalogTimer;
let searchTimer;
let searchController;
let mutationPending = false;
let preferenceRequest = Promise.resolve();
let api = requestJson;
let clientStore;
const statsRefreshes = new Map();
const numberLabel = new Intl.NumberFormat('zh-CN');

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function svg(type) {
  return `<svg class="ship-icon" viewBox="0 0 24 24" aria-hidden="true">${Object.hasOwn(silhouettes, type) ? silhouettes[type] : silhouettes.Anchor}</svg>`;
}

function tierLabel(tier) {
  return `<span class="tier ${tier === 11 ? 'super' : ''}">${ROMAN[tier] ?? '–'}</span>`;
}

function bannerTierLabel(tier) {
  return `TIER ${esc(formatTier(tier)).replace(ROMAN[11], tierLabel(11))}`;
}

function weightLabel(weight) {
  return `${weight.toFixed(2)}×`;
}

function probabilityLabel(probability) {
  const percent = probability * 100;
  return percent > 0 && percent < 0.1 ? '&lt;0.1%' : `${percent.toFixed(1)}%`;
}

function categoryBadge(key) {
  const category = Object.hasOwn(CATEGORIES, key) ? key : 'techtree';
  return `<span class="badge category ${category}"><i class="category-dot ${category}"></i>${CATEGORIES[category]}</span>`;
}

function nationName(key) {
  return esc(Object.hasOwn(NATIONS, key) ? NATIONS[key] : key);
}

function modeBadge(player) {
  return `<span class="badge ${player.syncMode}"><i class="status-dot ${player.syncMode}"></i>${modes[player.syncMode]}</span>`;
}

function shipImageCandidates(ship, thumb) {
  const images = ship.images ?? {};
  const urls = thumb ? [images.small, images.medium] : [images.large, images.medium, images.small];
  return [...new Set(urls.filter(url => parseShipImageUrl(url)))];
}

function shipVisual(ship, thumb = false) {
  const rawUrls = shipImageCandidates(ship, thumb);
  const proxyUrls = rawUrls.map(raw => `/api/ship-image?u=${encodeURIComponent(raw)}`);
  const [primary, ...fallbacks] = [...proxyUrls, ...rawUrls];
  return `<div class="ship-visual ${thumb ? 'thumbnail' : ''}">${svg(ship.type)}${primary
    ? `<img src="${esc(primary)}" ${fallbacks.length ? `data-fallback="${esc(fallbacks.join(' '))}"` : ''} alt="" ${thumb ? 'loading="lazy"' : ''} decoding="async">` : ''}</div>`;
}

function syncLoadedImages(root = document) {
  for (const img of root.querySelectorAll('.ship-visual img')) {
    if (img.complete && img.naturalWidth > 0) img.parentElement.classList.add('has-image');
  }
}

function timeLabel(value) {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '尚未同步';
}

function notify(message, { error = false, undo, reauth = false } = {}) {
  const toast = $('#toast');
  (document.querySelector('dialog[open]') ?? document.body).append(toast);
  clearTimeout(toastTimer);
  toast.classList.toggle('error', error);
  toast.innerHTML = `<span>${esc(message)}</span>${undo ? '<button data-action="undo-blacklist">撤回</button>' : ''}
    ${reauth ? '<a class="button" href="/api/auth/login">WG 登录</a>' : ''}`;
  toast.hidden = false;
  toast.undo = undo;
  toastTimer = setTimeout(() => { toast.hidden = true; }, undo ? 8500 : 5500);
}

function errorNotice(error) {
  notify(error.message || '操作失败，请重试', { error: true, reauth: error.data?.needReauth });
}

function playerById(id) { return state.players.find(player => player.accountId === id); }
function activePlayer() { return playerById(state.active); }
function readingPort() { return playerById(state.portAccount) ?? activePlayer(); }
function updateCatalog(data) {
  state.encyclopedia = { shipCount: data.shipCount, updatedAt: data.updatedAt, refreshing: data.refreshing, error: data.error };
  state.catalog = data.ships;
  state.shipById = new Map(state.catalog.map(ship => [ship.shipId, ship]));
}

function persistActive() {
  try { localStorage.setItem('activeAccount', state.active ?? ''); } catch { /* Optional browser preference. */ }
}

function activeFromStorage() {
  try { return localStorage.getItem('activeAccount'); } catch { return null; }
}

async function loadBootstrap(data) {
  data ??= await api('/api/bootstrap');
  state.ready = true;
  state.config = data.config;
  state.encyclopedia = data.encyclopedia;
  state.players = data.players;
  state.preferences = data.preferences;
  state.history = data.history;
  if (!activePlayer()) state.active = playerById(activeFromStorage())?.accountId ?? state.players[0]?.accountId;
  state.selected = new Set([...state.selected].filter(id => playerById(id)));
  if (!state.players.length) state.rosterInitialized = false;
  if (!state.rosterInitialized) {
    const ordered = [...new Set([state.active, ...state.players.map(player => player.accountId)])].filter(Boolean);
    state.selected = new Set(ordered.slice(0, 3));
    state.rosterInitialized = state.players.length >= 2;
  }
  persistActive();
}

function watchCatalog() {
  clearTimeout(catalogTimer);
  if (!state.encyclopedia.refreshing) return;
  catalogTimer = setTimeout(async () => {
    try {
      updateCatalog(await api('/api/encyclopedia'));
      render();
      watchCatalog();
    } catch (error) {
      errorNotice(error);
    }
  }, 1400);
}

function renderHeader() {
  const player = activePlayer();
  const info = state.encyclopedia;
  $('#realm').textContent = (state.config.realm ?? 'asia').toUpperCase();
  const catalog = $('#catalog-status');
  catalog.disabled = !state.ready || !state.config.hasAppId || Boolean(info.refreshing);
  catalog.innerHTML = `<i class="status-dot ${info.shipCount ? 'ready' : ''}"></i>${info.refreshing ? '同步百科中'
    : info.shipCount ? `百科 <span class="mono">${info.shipCount.toLocaleString('zh-CN')}</span>` : state.ready ? '离线百科' : '读取百科'}`;
  catalog.title = info.error || (info.updatedAt ? `更新于 ${timeLabel(info.updatedAt)}，点击刷新` : '点击刷新亚服百科');
  $('#commander').innerHTML = player
    ? `<span class="commander-icon">${svg('Anchor')}</span><span class="commander-copy"><strong>${esc(player.nickname)}</strong>
      <small><i class="status-dot ${player.syncMode}"></i>${modes[player.syncMode]} · <span class="mono">${shipIdsFor(player).size}</span> 艘</small></span><span aria-hidden="true">⌄</span>`
    : '<span class="commander-icon">＋</span><span class="commander-copy"><strong>账号与队友管理</strong><small>添加指挥官</small></span><span aria-hidden="true">⌄</span>';
  $('#storage-warning').hidden = !clientStore?.memoryOnly;
}

function button(label, action, attrs = '', classes = '') {
  return `<button type="button" class="${classes}" data-action="${action}" ${attrs}>${label}</button>`;
}

function tierButton(value, attrs) {
  return button(ROMAN[value], 'filter-toggle', attrs, `chip mono ${value === 11 ? 'super' : ''}`);
}

function groupHeading(label, key) {
  return `<div class="group-head"><h3>${label}</h3><div>${button('全选', 'filter-all', `data-key="${key}"`, 'text-button')}
    ${button('重置', 'filter-reset', `data-key="${key}"`, 'text-button')}</div></div>`;
}

function availableNations() {
  return [...Object.keys(NATIONS), ...new Set(state.catalog.map(ship => ship.nation).filter(key => key && !Object.hasOwn(NATIONS, key)))];
}

function optionsFor(key) {
  return { tiers: TIERS, types: typeKeys, nations: availableNations(), categories: categoryKeys }[key];
}

function renderFilter(key, filters, counts = new Map(), dimMissing = false) {
  const heading = { tiers: '等级', types: '舰种', nations: '国家', categories: '船型' }[key];
  const items = optionsFor(key).map(value => {
    const selected = filters[key]?.includes(value) ?? false;
    const attrs = `data-key="${key}" data-value="${esc(value)}" aria-pressed="${selected}"`;
    if (key === 'tiers') return tierButton(value, attrs);
    if (key === 'types') return button(`${svg(value)} ${TYPES[value]} <span class="mono chip-count">${counts.get(value) ?? 0}</span>`, 'filter-toggle', attrs, 'chip');
    if (key === 'categories') return button(`<i class="category-dot ${value}"></i>${CATEGORIES[value]}`, 'filter-toggle', attrs, 'chip');
    return button(nationName(value), 'filter-toggle', attrs, `chip ${dimMissing && !counts.has(value) ? 'unavailable' : ''}`);
  }).join('');
  const presets = key === 'tiers' ? `<div class="chip-presets">
    ${button('VIII–X', 'tier-preset', 'data-value="high"', 'chip mono')}
    ${button('V–VII', 'tier-preset', 'data-value="mid"', 'chip mono')}
    ${button('全部', 'tier-preset', 'data-value="all"', 'chip')}</div>` : '';
  return `<section class="filter-group">${groupHeading(heading, key)}<div class="chip-grid ${key === 'tiers' ? 'levels' : key}">${items}</div>${presets}</section>`;
}

function selectOption(value, label, selected) {
  return `<option value="${esc(value)}" ${selected ? 'selected' : ''}>${esc(label)}</option>`;
}

function toggle(label, attrs, value, extra = '') {
  return `<label class="check" ${extra}><input type="checkbox" ${attrs} ${value ? 'checked' : ''}><span>${label}</span></label>`;
}

function renderPreferences() {
  const prefs = state.preferences;
  return `<section class="filter-group"><div class="group-head"><h3>降重与偏好</h3></div>
    <div class="option-row">${toggle('开过降重', 'data-preference="decayEnabled"', prefs.decayEnabled)}
    <select aria-label="降重强度" data-preference="decayFactor" ${prefs.decayEnabled ? '' : 'disabled'}>
      ${[[.65, '轻'], [.4, '标准'], [.15, '强']].map(([value, name]) => selectOption(value, name, prefs.decayFactor === value)).join('')}
    </select></div>
    <div class="option-row">${toggle('冷板凳加权', 'data-preference="benchEnabled"', prefs.benchEnabled, 'title="历史场次越少越容易抽到"')}</div>
    <div class="option-row">${toggle('排除活动/测试船', 'data-preference="excludeEventShips"', prefs.excludeEventShips)}</div></section>`;
}

function countsBy(ships, key) {
  const counts = new Map();
  for (const ship of ships) counts.set(ship[key], (counts.get(ship[key]) ?? 0) + 1);
  return counts;
}

function soloPool() {
  const player = activePlayer();
  return player ? buildPool(player, state.catalog, state.soloFilters, state.preferences)
    : { candidates: [], candidateCount: 0, portCount: 0 };
}

function renderSoloFilters(pool) {
  const player = activePlayer();
  const filters = state.soloFilters;
  const typePool = player ? buildPool(player, state.catalog, { ...filters, types: null }, state.preferences) : pool;
  const owned = player ? shipIdsFor(player) : new Set();
  $('#solo-filters').innerHTML = `<div class="panel-head"><h2>筛选控制台</h2></div><div class="controls-body">
    ${renderFilter('types', filters, countsBy(typePool.candidates.map(item => item.ship), 'type'))}
    ${renderFilter('tiers', filters)}${renderFilter('categories', filters)}
    ${renderFilter('nations', filters, countsBy(state.catalog.filter(ship => owned.has(String(ship.shipId))), 'nation'), true)}
    ${renderPreferences()}</div><div class="controls-foot">
    <span>候选船池 <strong class="mono">${pool.candidateCount}</strong> <span class="mono">/ ${pool.portCount}</span> 艘</span>
    ${button('查看候选池权重', 'weights-open', pool.candidateCount ? '' : 'disabled')}</div>`;
}

function radar() { return `<div class="radar" aria-hidden="true"><b>000°</b>${svg('Anchor')}</div>`; }

function onboarding() {
  if (!state.ready) return '<p class="stage-note">正在读取指挥官档案…</p>';
  return `<div class="stage-actions">
    ${button('输入亚服昵称添加指挥官', 'open-accounts', 'data-focus="nickname"', 'gold')}
    ${button('载入示例舰队（离线体验）', 'demo-load')}
    ${button('导入小队分享码/JSON', 'import-open')}</div>`;
}

function stageHead(title, status, ready = false) {
  return `<header class="stage-header"><h2>${title}</h2><span class="badge mono stage-status ${ready ? 'result-ready' : ''}"><i class="status-dot ${ready ? 'demo' : 'ready'}"></i>${status}</span></header>`;
}

function statsStrip(pick, full = false) {
  return `<div class="stats-strip"><span>当前权重 <strong class="mono">${weightLabel(pick.weight)}</strong></span>
    <span>本次命中率 <strong class="mono">${probabilityLabel(pick.probability)}</strong></span>${full
    ? `<span>本轮已开 <strong class="mono">${pick.recentCount}</strong> 次</span><span>历史场次 <strong class="mono">${pick.battles}</strong> 场</span>`
    : `<span>可选 <strong class="mono">${pick.candidateCount}</strong> 艘</span>`}</div>`;
}

function formatShipStats(stats) {
  if (!Number.isSafeInteger(stats?.pvpBattles) || stats.pvpBattles <= 0) return null;
  const { pvpBattles, wins, damage, frags } = stats;
  if (![wins, damage, frags].every(value => Number.isSafeInteger(value) && value >= 0)) return null;
  const rate = wins / pvpBattles * 100;
  const band = rate < 47 ? 'low' : rate < 52 ? 'normal' : rate < 56 ? 'green' : rate < 60 ? 'blue' : 'top';
  return {
    winRate: `<strong class="mono win-rate ${band}">${rate.toFixed(1)}%</strong>`,
    avgDamage: numberLabel.format(Math.round(damage / pvpBattles)),
    avgFrags: (frags / pvpBattles).toFixed(2),
    battles: numberLabel.format(pvpBattles),
  };
}

function pvpStrip(player, ship, full = false) {
  const stats = formatShipStats(player.shipStats?.[ship.shipId]);
  if (!stats) return '<span class="pvp-empty muted">暂无随机战绩</span>';
  return `<div class="pvp-strip${full ? '' : ' compact'}">
    <div class="pvp-metric"><span>${full ? '随机胜率' : '胜率'}</span> ${stats.winRate}</div>
    <div class="pvp-metric"><span>场均伤害</span> <strong class="mono">${stats.avgDamage}</strong></div>
    ${full ? `<div class="pvp-metric"><span>场均击沉</span> <strong class="mono">${stats.avgFrags}</strong></div>` : ''}
    <div class="pvp-metric"><span>随机场次</span> <strong class="mono">${stats.battles}</strong></div></div>`;
}

function shipIdentity(ship) {
  return `<div class="result-name">${tierLabel(ship.tier)}<span title="${esc(TYPES[ship.type] ?? ship.type)}">${svg(ship.type)}</span>
    <h3>${esc(ship.name)}</h3></div><div class="result-meta"><span class="muted">${nationName(ship.nation)}</span>${categoryBadge(ship.category)}</div>`;
}

function slot(id = 'solo') { return `<div class="slot" data-slot="${id}" aria-hidden="true"></div>`; }

function renderSoloStage(pool) {
  const stage = $('#solo-stage');
  const player = activePlayer();
  if (state.pendingDraw?.view === 'solo') {
    if (!stage.querySelector('[data-slot]')) stage.innerHTML = `${stageHead('抽船舞台', '搜索中')}
      <div class="stage-content">${radar()}${slot()}</div>`;
    return;
  }
  const pick = state.soloPick;
  if (pick) {
    stage.innerHTML = `${stageHead('抽船舞台', '战舰已揭晓', true)}
      <div class="stage-content revealed" data-category="${esc(pick.ship.category)}" data-super="${pick.ship.tier === 11}">
      ${shipVisual(pick.ship)}${shipIdentity(pick.ship)}${pvpStrip(player, pick.ship, true)}${statsStrip(pick, true)}
      <div class="stage-actions">${button('确认出击（计入降重）', 'solo-confirm', '', 'gold')}
      ${button('换一艘', 'solo-draw')}${button('拉黑此船', 'blacklist', `data-account="${player.accountId}" data-ship="${pick.ship.shipId}"`, 'danger')}</div></div>`;
    return;
  }
  const noCatalog = state.ready && !state.encyclopedia.shipCount;
  const message = player ? (pool.candidateCount ? `当前有 ${pool.candidateCount} 艘战舰符合条件。`
    : '当前筛选没有可出击的战舰，请调整筛选或同步舰队。') : '添加亚服账号后即可从自己的舰队随机抽船。';
  stage.innerHTML = `${stageHead('抽船舞台', '待命')}<div class="stage-content">${radar()}<h3>${player ? '舰队待命' : '等待指挥官入港'}</h3>
    <p class="stage-note">${message}</p>${player ? `${button('随机抽取战舰', 'solo-draw', pool.candidateCount ? '' : 'disabled', 'gold stage-gold')}
    <span class="key-hint"><kbd>Space</kbd> 快速抽取</span>` : onboarding()}
    ${player && noCatalog && player.syncMode !== 'demo' ? onboarding() : ''}</div>`;
}

function resultSummary(results) {
  const wins = results.filter(result => result === 'win').length;
  const losses = results.filter(result => result === 'loss').length;
  const trend = wins > losses ? 'up' : wins < losses ? 'down' : 'even';
  return wins + losses ? `<span class="history-summary mono" data-trend="${trend}">${wins}胜 ${losses}负 · ${(wins / (wins + losses) * 100).toFixed(1)}%</span>` : '';
}

function resultButtons(entry, result, applyGroup = false) {
  return ['win', 'loss'].map(value => button(value === 'win' ? '胜' : '负', 'history-result',
    `data-entry="${esc(entry.entryId)}" data-group="${applyGroup}" data-value="${value}" data-selected="${value === result}"
    aria-pressed="${value === result}"`, `result-button ${value}`)).join('');
}

function damageLabel(damage) {
  if (damage == null) return '';
  const value = damage >= 10000 ? `${(damage / 10000).toFixed(1)}万` : numberLabel.format(damage);
  return `<span class="muted mono" title="本局伤害 ${numberLabel.format(damage)}">${value}</span>`;
}

function renderHistory(pool) {
  const player = activePlayer();
  const history = state.history.filter(entry => entry.accountId === player?.accountId);
  $('#history-panel').innerHTML = `<div class="panel-head"><h2>本轮出击记录</h2>
    <div class="inline-actions">${resultSummary(history.map(entry => entry.result))}
    ${player && player.syncMode !== 'demo' ? button('同步 WG 胜负', 'history-sync', 'data-view="solo"', 'text-button') : ''}
    ${button('重置本轮降重', 'history-reset', player?.roundCounter ? '' : 'disabled', 'text-button')}</div></div><div class="history-list">
    ${history.length ? history.map(entry => {
      const ship = state.shipById.get(entry.shipId);
      const count = player.drawCounts[entry.shipId]?.recentCount ?? 0;
      const factor = decayMultiplier(player, entry.shipId, state.preferences, pool.candidateCount);
      return `<div class="history-chip" data-result="${esc(entry.result ?? '')}" title="${timeLabel(entry.at)}">${tierLabel(ship?.tier)} ${esc(ship?.name ?? entry.shipId)}
        <span class="mono muted">${count} 次</span><span class="mono tier">×${factor.toFixed(2)}</span>
        ${damageLabel(entry.battleDamage)}${resultButtons(entry, entry.result)}
        ${button('×', 'history-undo', `data-entry="${esc(entry.entryId)}" aria-label="撤销 ${esc(ship?.name ?? entry.shipId)} 出击"`, 'icon-button danger')}</div>`;
    }).join('') : '<p class="empty">确认出击后，战舰会记录在这里。</p>'}</div>`;
}

function divisionMembers() {
  return [...state.selected].map(id => ({ player: playerById(id), types: state.memberTypes.get(id) })).filter(item => item.player);
}

function divisionFilters() {
  return { ...state.divisionFilters, tiers: state.explicitTier ? state.divisionFilters.tiers : null };
}

function renderDivisionRoster(members) {
  $('#division-roster').innerHTML = `<div class="panel-head"><h2>成员编组</h2><div class="inline-actions">
    <span class="muted">已选 <span class="mono">${members.length}</span> / 5 位</span>${button('＋ 添加队友', 'open-accounts')}
    ${button('复制小队分享链接', 'share-copy', shareMembers().length ? '' : 'disabled')}</div></div>
    <div class="roster-body">${state.players.length ? state.players.map(player => {
      const selected = state.selected.has(player.accountId);
      const types = state.memberTypes.get(player.accountId);
      return `<article class="member ${selected ? 'selected' : ''}">
        ${toggle(esc(player.nickname), `data-member="${player.accountId}" ${!selected && members.length >= 5 ? 'disabled' : ''}`, selected)}
        <p><i class="status-dot ${player.syncMode}"></i> ${modes[player.syncMode]} · <span class="mono">${shipIdsFor(player).size}</span> 艘</p>
        ${selected ? `<div class="member-icons" aria-label="独立舰种筛选">${typeKeys.map(type => button(svg(type), 'member-type',
          `aria-label="${TYPES[type]}" title="${TYPES[type]}" data-account="${player.accountId}" data-value="${type}" aria-pressed="${types?.includes(type) ?? false}"`, 'chip')).join('')}</div>` : ''}
      </article>`;
    }).join('') : '<p class="empty">添加至少两位指挥官后即可开始编组。</p>'}</div>`;
}

function renderDivisionFilters(tiers) {
  const filters = state.divisionFilters;
  $('#division-filters').innerHTML = `<div class="panel-head"><h2>规则与公共筛选</h2></div><div class="controls-body">
    <section class="filter-group"><div class="group-head"><h3>等级模式</h3></div><div class="segmented">
      ${button('自动随机共同等级', 'tier-mode', `data-value="auto" aria-pressed="${!state.explicitTier}"`, 'chip')}
      ${button('指定等级范围', 'tier-mode', `data-value="explicit" aria-pressed="${state.explicitTier}"`, 'chip')}</div>
      <div class="common-tiers">当前可共抽共同等级 <div class="tier-list">${tiers.length
        ? tiers.map(tier => `<span class="common-tier mono">${formatTier(tier, '/')}</span>`).join('') : '<span>暂无共同等级</span>'}</div></div></section>
    ${state.explicitTier ? renderFilter('tiers', filters) : ''}${renderFilter('categories', filters)}${renderFilter('nations', filters)}
    <section class="filter-group"><div class="group-head"><h3>分舰队合规</h3></div>
      <div class="option-row">${toggle('允许 X 与 ★ 混编同抽', 'data-rule="mixTenAndSuper"', state.rules.mixTenAndSuper)}</div>
      <div class="option-row">${toggle('最多 1 航母', 'data-rule="maxCV"', state.rules.maxCV === 1)}</div>
      <div class="option-row"><label class="field">潜艇上限
      <select data-rule="maxSS">${[[1, '最多 1 潜艇'], [2, '最多 2 潜艇'], ['', '不限']].map(([value, label]) => selectOption(value, label, state.rules.maxSS === (value || null))).join('')}</select></label></div>
      <div class="option-row">${toggle('禁止撞同船', 'data-rule="noDuplicateShip"', state.rules.noDuplicateShip)}</div></section>
    ${renderPreferences()}</div>`;
}

function divisionCard(member, pick, pending) {
  const { player } = member;
  const id = player.accountId;
  const rolling = pending && (!pending.member || pending.member === id);
  return `<article class="division-card${pick ? ' revealed' : ''}"${pick ? ` data-category="${esc(pick.ship.category)}" data-super="${pick.ship.tier === 11}"` : ''}>
    <header class="division-card-head"><i class="status-dot ${esc(player.syncMode)}" aria-hidden="true"></i><strong>${esc(player.nickname)}</strong></header>
    ${rolling ? slot(id) : pick ? `${shipVisual(pick.ship)}${shipIdentity(pick.ship)}${pvpStrip(player, pick.ship)}${statsStrip(pick)}`
    : `<div class="ship-visual">${svg('Anchor')}</div><span class="muted">等待抽取</span>`}
    ${state.divisionPick && !pending ? `<div class="stage-actions">
      ${button(state.divisionPick.tier === MIXED_TIER ? '单独换一艘' : '单独换一艘同级', 'division-reroll', `data-account="${id}"`)}
      ${pick ? button('拉黑此船', 'blacklist', `data-account="${id}" data-ship="${pick.ship.shipId}"`, 'danger') : ''}</div>` : ''}
  </article>`;
}

function renderDivisionStage(members, tiers) {
  const stage = $('#division-stage');
  const pending = state.pendingDraw?.view === 'division' ? state.pendingDraw : null;
  if (pending && stage.querySelector('[data-slot]')) return;
  const result = state.divisionPick;
  const tier = pending?.tier ?? result?.tier;
  const tierText = tier ? bannerTierLabel(tier) : '待揭晓';
  const confirmable = result?.picks.length === members.length && result.picks.every(pick => pick.ship);
  stage.innerHTML = `${stageHead('阵容揭晓', pending ? '搜索中' : result ? '阵容已揭晓' : '编组待命', Boolean(result && !pending))}
    <div class="division-stage-body"><div class="banner">${svg('Anchor')} 分舰队出击等级 <strong class="mono">${tierText}</strong></div>
    ${members.length < 2 ? `<div class="stage-hint">选择 2–5 位指挥官组成分舰队。${state.players.length < 2 ? `<div>${onboarding()}</div>` : ''}</div>`
    : `<div class="division-cards">${members.map(member => divisionCard(member, result?.picks.find(pick => pick.accountId === member.player.accountId && pick.ship), pending)).join('')}</div>`}
    ${pending ? '' : `<div class="stage-actions">${result
      ? `${button('全队确认出击（各自降重）', 'division-confirm', confirmable ? '' : 'disabled', 'gold stage-gold')}
        ${button('全队重抽', 'division-draw', tiers.length ? '' : 'disabled')}`
      : button('抽取分舰队阵容', 'division-draw', tiers.length ? '' : 'disabled', 'gold stage-gold')}</div>`}
    </div>`;
}

function renderDivisionHistory(members) {
  const groups = new Map();
  for (const entry of state.history) {
    if (entry.mode !== 'division' || !entry.groupId) continue;
    if (!groups.has(entry.groupId)) groups.set(entry.groupId, []);
    groups.get(entry.groupId).push(entry);
  }
  const sorties = [...groups.values()].filter(entries => entries.some(entry => state.selected.has(entry.accountId)))
    .map(entries => ({
      entries, result: entries.every(entry => entry.result === entries[0].result) ? entries[0].result : null,
    }));
  $('#division-history').innerHTML = `<div class="panel-head"><h2>本轮分舰队战绩</h2><div class="inline-actions">
    ${resultSummary(sorties.map(sortie => sortie.result))}
    ${members.some(({ player }) => player.syncMode !== 'demo') ? button('同步 WG 胜负', 'history-sync', 'data-view="division"', 'text-button') : ''}
    </div></div><div class="history-list division-history-list">
    ${sorties.length ? sorties.map(({ entries, result }) => {
      const first = entries[0];
      const tiers = [...new Set(entries.map(entry => state.shipById.get(entry.shipId)?.tier).filter(Boolean))].sort((a, b) => a - b);
      const tier = first.tier != null ? formatTier(first.tier) : tiers.map(value => formatTier(value)).join(' / ') || '–';
      return `<article class="division-history-row" data-result="${esc(result ?? '')}">
        <div class="history-group-meta"><strong class="mono">TIER ${tier}</strong>
          <time class="muted" datetime="${esc(first.at)}">${timeLabel(first.at)}</time></div>
        <div class="history-members">${entries.map(entry => {
          const ship = state.shipById.get(entry.shipId);
          return `<span class="history-chip"><span class="muted">${esc(playerById(entry.accountId)?.nickname ?? entry.accountId)}</span>
            ${tierLabel(ship?.tier)} ${esc(ship?.name ?? entry.shipId)} ${damageLabel(entry.battleDamage)}</span>`;
        }).join('')}</div>
        <div class="inline-actions">${resultButtons(first, result, true)}
          ${button('撤销整局', 'history-undo-group', `data-group="${esc(first.groupId)}"`, 'text-button danger')}</div></article>`;
    }).join('') : '<p class="empty">确认分舰队出击后，整局阵容会记录在这里。</p>'}</div>`;
}

function renderDivision() {
  const members = divisionMembers();
  const tiers = commonTiers(members, state.catalog, divisionFilters(), state.preferences, state.rules);
  renderDivisionRoster(members);
  renderDivisionFilters(tiers);
  renderDivisionStage(members, tiers);
  renderDivisionHistory(members);
}

const portTabs = { all: '全部船只', active: '现役在港', blacklist: '黑名单', sold: '已标记卖出' };
const PAGE_SIZE = 45;

function renderPortControls() {
  const player = readingPort();
  $('#port-controls').innerHTML = player ? `<div class="port-top">
    <label class="field">查看港口 <select id="port-player">${state.players.map(item => selectOption(
      item.accountId, item.nickname, player.accountId === item.accountId,
    )).join('')}</select></label>
    <label class="port-search"><span class="sr-only">搜索船名</span><input type="search" id="port-search" value="${esc(state.portQuery)}" placeholder="搜索船名或舰船 ID"></label>
    ${button('手动添加战舰', 'manual-open')}</div>
    <p id="port-notice" class="notice-line port-notice" ${player.syncMode === 'stats' ? '' : 'hidden'}>昵称模式自动包含历史出战过的所有战舰；如果某艘船已卖掉，点右侧「标记卖出」即可永久排除；新买未出港的船可点「手动添加战舰」补齐。</p>
    <div class="port-filters"><div class="port-tabs">${Object.entries(portTabs).map(([key, label]) => button(label,
      'port-tab', `data-value="${key}" aria-pressed="${state.portTab === key}"`, 'chip')).join('')}</div>
    <div class="inline-actions"><label class="field">等级 <select id="port-tier">
      ${selectOption('', '全部等级', !state.portTier)}${TIERS.map(tier => selectOption(tier, ROMAN[tier], state.portTier === String(tier))).join('')}</select></label>
      <label class="field">舰种 <select id="port-type">${selectOption('', '全部舰种', !state.portType)}
      ${typeKeys.map(type => selectOption(type, TYPES[type], state.portType === type)).join('')}</select></label></div></div>`
    : `<div class="stage-content"><h2>还没有港口档案</h2>${onboarding()}</div>`;
}

function matchesSearch(ship, query) {
  return ship.name.toLowerCase().includes(query) || String(ship.shipId).includes(query);
}

function renderPortRows() {
  const panel = $('#port-list');
  const player = readingPort();
  if (!player) {
    panel.innerHTML = '';
    return;
  }
  const ids = shipIdsFor(player);
  const blacklist = new Set(player.blacklistIds);
  const sold = new Set(player.soldShipIds);
  const query = state.portQuery.trim().toLowerCase();
  const unknown = [...ids].filter(id => !state.shipById.has(Number(id)));
  const rows = [...ids].map(id => state.shipById.get(Number(id)) ?? { shipId: Number(id), name: `未知舰船 #${id}`, tier: null })
    .filter(ship => {
      const { shipId } = ship;
      const matchesTab = state.portTab === 'all' || (state.portTab === 'active' && !sold.has(shipId)) ||
        (state.portTab === 'blacklist' && blacklist.has(shipId)) || (state.portTab === 'sold' && sold.has(shipId));
      return matchesTab && matchesSearch(ship, query) && (!state.portTier || String(ship.tier) === state.portTier) &&
        (!state.portType || ship.type === state.portType);
    }).sort((a, b) => (b.tier ?? 0) - (a.tier ?? 0) || a.name.localeCompare(b.name, 'zh-CN'));
  const portPool = buildPool(player, state.catalog, {}, state.preferences);
  const weights = new Map(portPool.candidates.map(item => [item.ship.shipId, item.weight]));
  const pages = Math.ceil(rows.length / PAGE_SIZE);
  state.portPage = Math.max(0, Math.min(state.portPage, pages - 1));
  const start = state.portPage * PAGE_SIZE;
  const table = rows.slice(start, start + PAGE_SIZE).map(ship => {
    const id = ship.shipId;
    const black = blacklist.has(id);
    const isSold = sold.has(id);
    const attrs = `data-account="${player.accountId}" data-ship="${id}"`;
    const stats = formatShipStats(player.shipStats?.[id]);
    return `<tr><td>${shipVisual(ship, true)}</td><td>${tierLabel(ship.tier)}</td><td title="${esc(TYPES[ship.type] ?? '')}">${svg(ship.type)}<span class="sr-only">${esc(TYPES[ship.type] ?? '')}</span></td>
      <td class="table-name">${esc(ship.name)}</td><td>${nationName(ship.nation) || '–'}</td><td>${ship.category ? categoryBadge(ship.category) : '–'}</td>
      <td class="mono">${player.shipBattles[id] ?? 0}</td>
      <td>${stats?.winRate ?? '<span class="muted">暂无随机战绩</span>'}</td><td class="mono">${stats?.avgDamage ?? '–'}</td>
      <td class="mono">${weights.has(id) ? weightLabel(weights.get(id)) : '–'}</td>
      <td><div class="inline-actions">
      ${button(black ? '解除拉黑' : '拉黑', 'ship-patch', `${attrs} data-value="${black ? 'blacklist_remove' : 'blacklist_add'}"`, `table-action ${black ? '' : 'danger'}`)}
      ${button(isSold ? '恢复在港' : '标记卖出', 'ship-patch', `${attrs} data-value="${isSold ? 'sold_remove' : 'sold_add'}"`, 'table-action')}
      ${player.manualAddIds.includes(id) ? button('移除手动添加', 'ship-patch', `${attrs} data-value="manual_remove"`, 'table-action') : ''}
      </div></td></tr>`;
  }).join('');
  panel.innerHTML = `<p class="port-summary">共 <span class="mono">${rows.length}</span> 艘${unknown.length ? ` · ${unknown.length} 艘缺少百科资料，刷新百科后可重新匹配` : ''}</p>
    ${rows.length ? `<div class="table-wrap" tabindex="0" role="region" aria-label="港口舰船表格"><table aria-label="舰船列表"><thead><tr>
      <th>舰影</th><th>等级</th><th>舰种</th><th>船名</th><th>国家</th><th>船型</th><th>场次</th><th>随机胜率</th><th>场均伤害</th><th>当前权重</th><th>操作</th>
      </tr></thead><tbody>${table}</tbody></table></div>` : '<p class="empty">当前条件下没有战舰。</p>'}
    ${pages > 1 ? `<div class="inline-actions port-summary">
      ${button('上一页', 'port-page', `data-value="-1" ${state.portPage === 0 ? 'disabled' : ''}`)}
      <span class="mono">${state.portPage + 1} / ${pages}</span>
      ${button('下一页', 'port-page', `data-value="1" ${state.portPage + 1 === pages ? 'disabled' : ''}`)}</div>` : ''}`;
  syncLoadedImages(panel);
}

function renderAccounts() {
  $('#wg-login').hidden = Boolean(clientStore) || !state.config.hasAppId;
  $('#nickname').disabled = !state.ready;
  $('#accounts-dialog [data-action="share-copy"]').disabled = !shareMembers().length;
  $('#remove-demo').hidden = !state.players.some(player => player.syncMode === 'demo');
  $('#saved-count').textContent = `${state.players.length} 位`;
  $('#account-list').innerHTML = state.players.length ? state.players.map(player => {
    const attrs = `data-account="${player.accountId}"`;
    const expired = player.syncMode === 'port' && !player.hasValidToken;
    return `<div class="saved-player"><div><strong>${esc(player.nickname)}</strong> ${modeBadge(player)}
      <p>${shipIdsFor(player).size} 艘 · ${timeLabel(player.syncedAt)}${expired ? ' · 需重新授权' : ''}</p></div>
      <div class="inline-actions">
      ${button(state.active === player.accountId ? '当前指挥官' : '设为当前', 'set-active', `${attrs} ${state.active === player.accountId ? 'disabled' : ''}`)}
      ${player.syncMode === 'demo' ? '' : button('刷新', 'player-refresh', attrs)}
      ${button('删除', 'player-delete', attrs, 'danger')}</div></div>`;
  }).join('') : '<p class="empty">搜索昵称或载入示例舰队即可添加指挥官。</p>';
}

function renderManual() {
  const player = readingPort();
  if (!player) return;
  const ids = shipIdsFor(player);
  const query = $('#manual-search').value.trim().toLowerCase();
  const matches = state.catalog.filter(ship => !ids.has(String(ship.shipId)) && matchesSearch(ship, query)).slice(0, 18);
  $('#manual-results').innerHTML = matches.map(ship => button(
    `<span>${tierLabel(ship.tier)} ${svg(ship.type)} ${esc(ship.name)}</span><span class="muted">${nationName(ship.nation)} · 添加</span>`,
    'ship-patch', `data-account="${player.accountId}" data-ship="${ship.shipId}" data-value="manual_add"`,
  )).join('') || '<p class="empty">没有匹配的可添加战舰。</p>';
}

function renderWeights() {
  const { candidates } = soloPool();
  $('#weights-content').innerHTML = candidates.length ? `<div class="table-wrap"><table aria-label="候选池权重">
    <thead><tr><th>等级</th><th>舰船</th><th>本轮次数</th><th>历史场次</th><th>权重</th><th>命中率</th></tr></thead>
    <tbody>${[...candidates].sort((a, b) => b.weight - a.weight || b.ship.tier - a.ship.tier).map(pick =>
      `<tr><td>${tierLabel(pick.ship.tier)}</td><td>${svg(pick.ship.type)} ${esc(pick.ship.name)}</td><td class="mono">${pick.recentCount}</td>
      <td class="mono">${pick.battles}</td><td class="mono">${weightLabel(pick.weight)}</td><td class="mono">${probabilityLabel(pick.probability)}</td></tr>`,
    ).join('')}</tbody></table></div>` : '<p class="empty">当前没有候选战舰。</p>';
}

function render() {
  renderHeader();
  const [kicker, title] = viewTitles[state.view];
  $('#view-kicker').textContent = kicker;
  $('#view-title').textContent = title;
  $('#view-summary').innerHTML = state.view === 'solo' && activePlayer()
    ? `${modeBadge(activePlayer())} <span class="mono">${shipIdsFor(activePlayer()).size}</span> 艘已入港`
    : state.view === 'division' ? '共同档位 · 每位成员独立舰种筛选'
      : state.view === 'port' ? '舰队、黑名单与出击权重' : '';
  for (const view of Object.keys(viewTitles)) {
    $(`#${view}-view`).hidden = view !== state.view;
    const tab = $(`.tabs a[href="#${view}"]`);
    if (view === state.view) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  if (state.view === 'solo') {
    const pool = soloPool();
    renderSoloFilters(pool);
    renderSoloStage(pool);
    renderHistory(pool);
  }
  if (state.view === 'division') renderDivision();
  if (state.view === 'port') {
    renderPortControls();
    renderPortRows();
  }
  if ($('#accounts-dialog').open) renderAccounts();
  if ($('#weights-dialog').open) renderWeights();
  syncLoadedImages();
}

function invalidateDraws() {
  state.pendingDraw = null;
  state.soloPick = null;
  state.divisionPick = null;
}

function setView() {
  const fragment = location.hash.slice(1);
  const nextView = Object.hasOwn(viewTitles, fragment) ? fragment : 'solo';
  const changed = nextView !== state.view;
  state.view = nextView;
  if (changed) window.scrollTo({ top: 0, behavior: 'instant' });
  render();
}

function filterClick(action, { key, value }) {
  const filters = state.view === 'division' ? state.divisionFilters : state.soloFilters;
  if (action === 'tier-preset') filters.tiers = { high: [8, 9, 10], mid: [5, 6, 7], all: null }[value];
  else if (action === 'filter-all') filters[key] = [...optionsFor(key)];
  else if (action === 'filter-reset') filters[key] = null;
  else {
    const selected = new Set(filters[key]);
    const entry = key === 'tiers' ? Number(value) : value;
    if (selected.has(entry)) selected.delete(entry);
    else selected.add(entry);
    filters[key] = selected.size ? [...selected] : null;
  }
  invalidateDraws();
  render();
  const match = [...document.querySelectorAll(`#${state.view}-filters [data-action="${action}"]`)].find(
    el => el.dataset.key === key && el.dataset.value === value,
  );
  match?.focus();
}

function applyPreference(key, value) {
  state.preferences[key] = value;
  invalidateDraws();
  render();
  document.querySelector(`#${state.view}-filters [data-preference="${key}"]`)?.focus();
  preferenceRequest = preferenceRequest.then(() => api('/api/preferences', 'PATCH', { [key]: value })).catch(errorNotice);
}

function slotLabel(ship) {
  return `${tierLabel(ship.tier)} ${svg(ship.type)} <strong>${esc(ship.name)}</strong>`;
}

function animatePicks(picks, view) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) return Promise.resolve();
  const slots = picks.map(pick => ({
    node: document.querySelector(`[data-slot="${view === 'solo' ? 'solo' : pick.accountId}"]`),
    pool: pick.candidates, finalShip: pick.ship,
  })).filter(item => item.node);
  if (!slots.length) return Promise.resolve();
  const delays = [45, 98, 155, 217, 285, 365, 452, 555, 671, 800];
  return Promise.all(delays.map((ms, index) => new Promise(resolve => setTimeout(() => {
    for (const { node, pool, finalShip } of slots) {
      if (!node.isConnected) continue;
      const ship = index === delays.length - 1 ? finalShip : pool[Math.floor(Math.random() * pool.length)]?.ship ?? finalShip;
      node.innerHTML = `<span class="slot-name">${slotLabel(ship)}</span>`;
      node.firstElementChild.animate([{ opacity: .35, transform: 'translateY(-13px)' },
        { opacity: 1, transform: 'translateY(0)' }], { duration: Math.min(115, 55 + index * 6), easing: 'ease-out' });
    }
    resolve();
  }, ms))));
}

async function performDraw(view, member) {
  if (state.pendingDraw || mutationPending) return;
  const player = activePlayer();
  const previous = state.divisionPick;
  if (view === 'solo' ? !player || !soloPool().candidateCount : (member && !previous)) return;
  const request = { view, member };
  state.pendingDraw = request;
  render();
  try {
    if (view === 'solo') {
      const result = await api('/api/draw/solo', 'POST', { accountId: player.accountId, filters: state.soloFilters, preferences: state.preferences });
      if (state.pendingDraw !== request) return;
      if (!result.pick) throw new Error('当前筛选没有可出击的战舰');
      await animatePicks([{ ...result.pick, candidates: result.candidates }], view);
      if (state.pendingDraw === request) state.soloPick = result.pick;
    } else {
      const body = {
        members: divisionMembers().map(({ player: item, types }) => ({ accountId: item.accountId, types })),
        filters: divisionFilters(), preferences: state.preferences, rules: state.rules,
      };
      if (member) Object.assign(body, { rerollMemberId: member, lockedTier: previous.tier,
        lockedPicks: previous.picks.filter(pick => pick.ship).map(pick => ({ accountId: pick.accountId, shipId: pick.ship.shipId })) });
      const result = await api('/api/draw/division', 'POST', body);
      if (state.pendingDraw !== request) return;
      request.tier = result.tier;
      if (state.view === 'division') {
        $('#division-stage .banner strong').innerHTML = bannerTierLabel(result.tier);
      }
      await animatePicks(result.picks, view);
      if (state.pendingDraw === request) state.divisionPick = member
        ? { ...result, picks: [...previous.picks.filter(pick => pick.accountId !== member), result.pick] }
        : result;
    }
  } catch (error) {
    if (state.pendingDraw === request) errorNotice(error);
  } finally {
    if (state.pendingDraw === request) {
      state.pendingDraw = null;
      render();
      if (state.view === view && document.activeElement === document.body && !document.querySelector('dialog[open]')) {
        $(`[data-action="${view}-confirm"]`)?.focus();
      }
    }
  }
}

async function mutate(work) {
  if (mutationPending || !state.ready) return;
  mutationPending = true;
  try {
    await preferenceRequest;
    await work();
  } catch (error) {
    errorNotice(error);
  } finally {
    mutationPending = false;
  }
}

async function refreshState(clearDraws = true) {
  await loadBootstrap();
  if (clearDraws) invalidateDraws();
  render();
}

function refreshPlayerStats(id) {
  if (!statsRefreshes.has(id)) {
    statsRefreshes.set(id, api(`/api/players/${id}/refresh?reconcile=1`, 'POST').finally(() => statsRefreshes.delete(id)));
  }
  return statsRefreshes.get(id);
}

async function backfillShipStats() {
  const players = state.players.filter(player => player.syncMode !== 'demo' && !Object.keys(player.shipStats ?? {}).length);
  const results = await Promise.allSettled(players.map(player => refreshPlayerStats(player.accountId)));
  if (results.some(result => result.status === 'fulfilled')) await refreshState(false);
}

async function syncHistory(view) {
  const players = view === 'solo' ? [activePlayer()] : divisionMembers().map(({ player }) => player);
  const results = await Promise.allSettled(players.filter(player => player && player.syncMode !== 'demo')
    .map(player => refreshPlayerStats(player.accountId)));
  const synced = results.filter(result => result.status === 'fulfilled');
  if (!synced.length) {
    if (results.length) throw results[0].reason;
    return;
  }
  const count = synced.reduce((total, { value }) => total + value.reconciledCount, 0);
  const failures = results.length - synced.length;
  await refreshState(false);
  const message = count ? `已核对 ${count} 局胜负` : 'WG 战绩暂未更新，可手动点击胜/负标记';
  notify(failures ? `${message} · ${failures} 位队友同步失败` : message);
}

async function confirmPicks(view) {
  if (state.pendingDraw) return;
  const result = view === 'solo' ? state.soloPick : state.divisionPick;
  if (!result) return;
  const picks = view === 'solo'
    ? [{ accountId: state.active, shipId: result.ship.shipId }]
    : result.picks.map(pick => ({ accountId: pick.accountId, shipId: pick.ship.shipId }));
  result.requestId ??= crypto.randomUUID();
  await api('/api/draw/confirm', 'POST', { picks, requestId: result.requestId, mode: view,
    ...(view === 'division' && { tier: result.tier }) });
  await refreshState();
  notify(view === 'solo' ? '已确认出击并更新降重' : '全队出击已记录');
}

async function patchShip(accountId, shipId, action, keepDivision = false) {
  const previous = state.divisionPick;
  const response = await api(`/api/players/${accountId}/ships`, 'PATCH', { shipId, action });
  state.players = state.players.map(player => player.accountId === accountId ? response.player : player);
  invalidateDraws();
  if (keepDivision && previous) {
    state.divisionPick = { tier: previous.tier, picks: previous.picks.filter(pick => pick.accountId !== accountId) };
  }
  render();
  if ($('#ships-dialog').open) renderManual();
  if (action === 'blacklist_add') notify('已加入黑名单', { undo: { accountId, shipId } });
  else notify({ blacklist_remove: '已解除拉黑', sold_add: '已标记卖出', sold_remove: '已恢复在港',
    manual_add: '已添加战舰', manual_remove: '已移除手动添加的战舰' }[action]);
}

function openAccounts(focus) {
  renderAccounts();
  const dialog = $('#accounts-dialog');
  if (!dialog.open) dialog.showModal();
  if (focus === 'nickname') $('#nickname').focus();
}

async function loadDemo() {
  const result = await api('/api/players/demo', 'POST');
  state.active = result.players[0].accountId;
  state.portAccount = null;
  state.selected = new Set(result.players.map(player => player.accountId));
  state.rosterInitialized = true;
  persistActive();
  updateCatalog(await (clientStore ? clientStore.catalogSnapshot() : api('/api/encyclopedia')));
  await refreshState();
  $('#accounts-dialog').close();
  notify('示例舰队已入港');
}

async function refreshCatalog() {
  clearTimeout(catalogTimer);
  state.encyclopedia.refreshing = true;
  renderHeader();
  try {
    updateCatalog(await api('/api/encyclopedia/refresh', 'POST'));
    invalidateDraws();
    render();
    notify(`百科已更新，共 ${state.encyclopedia.shipCount} 艘战舰`);
  } finally {
    state.encyclopedia.refreshing = false;
    renderHeader();
  }
}

async function searchNicknames(query) {
  searchController?.abort();
  const controller = new AbortController();
  searchController = controller;
  const target = $('#nickname-results');
  if (query.length < 3) {
    target.innerHTML = '';
    return;
  }
  if (!state.config.hasAppId) {
    target.textContent = clientStore ? '在线昵称查询暂不可用，请检查 WG_APP_ID 配置' : '请先在 .env 中配置 WG_APP_ID';
    return;
  }
  target.textContent = '正在搜索…';
  try {
    const data = await api(`/api/wg/search-player?q=${encodeURIComponent(query)}`, 'GET', undefined, controller.signal);
    if (controller.signal.aborted) return;
    target.innerHTML = data.players.map(player => button(`<strong>${esc(player.nickname)}</strong><span class="muted mono">${esc(player.accountId)}</span>`,
      'nickname-import', `data-account="${esc(player.accountId)}" data-nickname="${esc(player.nickname)}"`,
    )).join('') || '<p class="empty">没有找到匹配的亚服昵称。</p>';
  } catch (error) {
    if (!controller.signal.aborted) target.textContent = error.message;
  }
}

async function importNickname(accountId, nickname) {
  const data = await api('/api/players/import-nickname', 'POST', { accountId, nickname });
  if (!state.active) state.active = accountId;
  if (state.selected.size < 5) state.selected.add(accountId);
  clearTimeout(searchTimer);
  searchController?.abort();
  $('#nickname').value = '';
  $('#nickname-results').innerHTML = '';
  await refreshState();
  notify(`已同步 ${data.player.nickname}`);
}

function shareMembers() {
  return divisionMembers().map(({ player }) => player).filter(player => player.syncMode !== 'demo');
}

async function copyShareLink() {
  const members = shareMembers();
  if (!members.length) return;
  const url = new URL(location.pathname, location.origin);
  if (new URLSearchParams(location.search).get('mode') === 'cloudflare') url.searchParams.set('mode', 'cloudflare');
  url.hash = `share=${await encodeShare(members)}`;
  try {
    await navigator.clipboard.writeText(url.href);
    notify('已复制小队分享链接');
  } catch {
    $('#share-link').value = url.href;
    $('#share-link-dialog').showModal();
    $('#share-link').select();
  }
}

async function syncShare(code) {
  const payload = await decodeShare(code);
  const status = $('#share-status');
  const initialHash = location.hash;
  const label = `正在同步小队成员（${payload.members.map(player => player.nickname).join('、')}）`;
  status.textContent = label;
  status.hidden = false;
  if (document.querySelector('dialog[open]')) notify(label);
  try {
    const result = await api('/api/players/import-share', 'POST', payload);
    const selected = new Set(result.players.map(player => player.accountId));
    if (!selected.has(state.active)) state.active = result.players[0]?.accountId;
    await loadBootstrap();
    invalidateDraws();
    state.selected = selected;
    state.rosterInitialized = true;
    $('#import-dialog').close();
    $('#accounts-dialog').close();
    if (location.hash === initialHash || !location.hash.startsWith('#share=')) {
      history.replaceState(null, '', '#division');
      setView();
    }
    render();
    if (result.failures.length) {
      status.textContent = `已合并小队档案。船池同步失败，稍后可在账号管理中刷新。 ${result.failures.map(player => `${player.nickname}：${player.message}`).join('；')}`;
    } else {
      status.hidden = true;
      notify(`已同步 ${result.players.length} 位小队成员`);
    }
  } catch (error) {
    status.hidden = true;
    throw error;
  }
}

function importShareFromHash() {
  const hash = location.hash;
  if (hash.startsWith('#share=')) return mutate(() => syncShare(hash.slice(7)));
}

async function exportBackup() {
  if (!clientStore) {
    const link = document.createElement('a');
    link.href = '/api/export';
    link.download = 'wows-ship-picker-backup.json';
    link.click();
    return;
  }
  const { version, players, preferences, history: entries } = await api('/api/export');
  const blob = new Blob([JSON.stringify({ version, players, preferences, history: entries }, null, 2)], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'wows-ship-picker-backup.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

const actions = {
  'open-accounts': ({ focus }) => openAccounts(focus),
  'catalog-refresh': () => refreshCatalog().catch(errorNotice),
  'demo-load': () => mutate(loadDemo),
  'demo-remove': () => mutate(async () => {
    await api('/api/players/demo', 'DELETE');
    await refreshState();
    notify('已移除示例舰队');
  }),
  'nickname-import': ({ account, nickname }) => mutate(() => importNickname(account, nickname)),
  'player-refresh': ({ account }) => mutate(async () => {
    const result = await refreshPlayerStats(account);
    await refreshState();
    notify(`已刷新 ${result.player.nickname} 的舰队${result.reconciledCount ? ` · 核对 ${result.reconciledCount} 局胜负` : ''}`);
  }),
  'player-delete': ({ account }) => {
    if (!window.confirm(`删除 ${playerById(account)?.nickname} 的本地档案和出击记录？`)) return;
    return mutate(async () => {
      await api(`/api/players/${account}`, 'DELETE');
      await refreshState();
      notify('档案已删除');
    });
  },
  'set-active': ({ account }) => {
    state.active = account;
    state.portAccount = null;
    invalidateDraws();
    persistActive();
    render();
  },
  'backup-import': () => $('#backup-file').click(),
  'backup-export': () => exportBackup().catch(errorNotice),
  'import-open': () => {
    $('#import-dialog').showModal();
    $('#share-input').focus();
  },
  'share-copy': () => copyShareLink().catch(errorNotice),
  'weights-open': () => {
    renderWeights();
    $('#weights-dialog').showModal();
  },
  'manual-open': () => {
    $('#manual-search').value = '';
    renderManual();
    $('#ships-dialog').showModal();
    $('#manual-search').focus();
  },
  'solo-draw': () => performDraw('solo'),
  'solo-confirm': () => mutate(() => confirmPicks('solo')),
  'division-draw': () => performDraw('division'),
  'division-reroll': ({ account }) => performDraw('division', account),
  'division-confirm': () => mutate(() => confirmPicks('division')),
  'blacklist': ({ account, ship }) => mutate(() => patchShip(account, Number(ship), 'blacklist_add', state.view === 'division')),
  'undo-blacklist': () => {
    const undo = $('#toast').undo;
    if (undo) return mutate(() => patchShip(undo.accountId, undo.shipId, 'blacklist_remove', state.view === 'division'));
  },
  'ship-patch': ({ account, ship, value }) => mutate(() => patchShip(account, Number(ship), value)),
  'history-result': ({ entry, group, value, selected }) => mutate(async () => {
    await api(`/api/history/${entry}`, 'PATCH', { result: selected === 'true' ? null : value, applyGroup: group === 'true' });
    await refreshState(false);
    $(`[data-action="history-result"][data-entry="${CSS.escape(entry)}"][data-group="${group}"][data-value="${value}"]`)?.focus();
  }),
  'history-sync': ({ view }) => mutate(() => syncHistory(view)),
  'history-undo-group': ({ group }) => mutate(async () => {
    await api(`/api/history/group/${group}`, 'DELETE');
    await refreshState();
    notify('已撤销整局出击并回退队员降重计数');
  }),
  'history-undo': ({ entry }) => mutate(async () => {
    await api(`/api/history/${entry}`, 'DELETE');
    await refreshState();
    notify('已撤销出击并回退降重计数');
  }),
  'history-reset': () => {
    if (!window.confirm('清除当前指挥官的本轮出击记录和降重计数？')) return;
    return mutate(async () => {
      await api(`/api/players/${state.active}/reset-weights`, 'POST');
      await refreshState();
      notify('本轮记录和降重计数已重置');
    });
  },
  'tier-mode': ({ value }) => {
    state.explicitTier = value === 'explicit';
    invalidateDraws();
    render();
  },
  'member-type': ({ account, value }) => {
    const selected = new Set(state.memberTypes.get(account));
    if (selected.has(value)) selected.delete(value);
    else selected.add(value);
    if (selected.size) state.memberTypes.set(account, [...selected]);
    else state.memberTypes.delete(account);
    invalidateDraws();
    render();
  },
  'port-tab': ({ value }) => {
    state.portPage = 0;
    state.portTab = value;
    renderPortControls();
    renderPortRows();
    $(`[data-action="port-tab"][data-value="${value}"]`)?.focus();
  },
  'port-page': ({ value }) => {
    state.portPage += Number(value);
    renderPortRows();
  },
};

document.addEventListener('click', event => {
  const control = event.target.closest('[data-action]');
  if (!control || control.disabled) return;
  const action = control.dataset.action;
  if (action.startsWith('filter-') || action === 'tier-preset') filterClick(action, control.dataset);
  else actions[action]?.(control.dataset);
});

document.addEventListener('change', event => {
  const input = event.target;
  if (input.dataset.preference) {
    applyPreference(input.dataset.preference, input.type === 'checkbox' ? input.checked : Number(input.value));
  } else if (input.dataset.member) {
    if (input.checked && state.selected.size < 5) state.selected.add(input.dataset.member);
    if (!input.checked) state.selected.delete(input.dataset.member);
    invalidateDraws();
    render();
  } else if (input.dataset.rule) {
    const rule = input.dataset.rule;
    state.rules[rule] = ['noDuplicateShip', 'mixTenAndSuper'].includes(rule) ? input.checked
      : rule === 'maxCV' ? (input.checked ? 1 : null) : (Number(input.value) || null);
    invalidateDraws();
    render();
  } else if (['port-player', 'port-tier', 'port-type'].includes(input.id)) {
    const key = { 'port-player': 'portAccount', 'port-tier': 'portTier', 'port-type': 'portType' }[input.id];
    state[key] = input.value;
    state.portPage = 0;
    if (input.id === 'port-player') $('#port-notice').hidden = readingPort()?.syncMode !== 'stats';
    renderPortRows();
  } else if (input.id === 'backup-file' && input.files[0]) {
    const file = input.files[0];
    input.value = '';
    mutate(async () => {
      if (file.size > 8 * 1024 * 1024) throw new Error('导入文件超过 8 MB');
      let data;
      try { data = JSON.parse((await file.text()).replace(/^\uFEFF/, '')); }
      catch { throw new Error('请选择有效的 JSON 备份'); }
      const result = await api('/api/import', 'POST', data);
      await refreshState();
      $('#import-dialog').close();
      notify(`已导入 ${result.imported} 位指挥官的档案`);
    });
  }
});

$('#share-form').addEventListener('submit', event => {
  event.preventDefault();
  const input = $('#share-input').value.trim();
  const fragment = input.indexOf('#share=');
  mutate(() => syncShare(fragment === -1 ? input : input.slice(fragment + 7)));
});
$('#nickname').addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  clearTimeout(searchTimer);
  searchNicknames(event.currentTarget.value.trim());
});
$('#nickname').addEventListener('input', event => {
  clearTimeout(searchTimer);
  searchController?.abort();
  $('#nickname-results').innerHTML = '';
  const query = event.target.value.trim();
  searchTimer = setTimeout(() => searchNicknames(query), 240);
});
$('#manual-search').addEventListener('input', renderManual);
$('#port-view').addEventListener('input', event => {
  if (event.target.id !== 'port-search') return;
  state.portQuery = event.target.value;
  state.portPage = 0;
  renderPortRows();
});
document.addEventListener('load', event => {
  if (event.target.matches?.('.ship-visual img')) event.target.parentElement.classList.add('has-image');
}, true);
document.addEventListener('error', event => {
  const img = event.target;
  if (!img.matches?.('.ship-visual img')) return;
  img.parentElement.classList.remove('has-image');
  const [next, ...rest] = (img.dataset.fallback ?? '').split(' ').filter(Boolean);
  if (next) {
    if (rest.length) img.dataset.fallback = rest.join(' ');
    else delete img.dataset.fallback;
    img.src = next;
  } else {
    img.remove();
  }
}, true);
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('close', () => {
    const toast = $('#toast');
    if (dialog.contains(toast)) document.body.append(toast);
  });
}
window.addEventListener('hashchange', () => {
  setView();
  importShareFromHash();
});
document.addEventListener('keydown', event => {
  if (event.code !== 'Space' || event.repeat || event.altKey || event.ctrlKey || event.metaKey ||
      document.querySelector('dialog[open]') || event.target.closest('input, textarea, select, button, a, [contenteditable]')) return;
  if (state.view === 'solo' || state.view === 'division') {
    event.preventDefault();
    if (state.view === 'solo' || commonTiers(divisionMembers(), state.catalog, divisionFilters(), state.preferences, state.rules).length) {
      performDraw(state.view);
    }
  }
});

async function initialize() {
  setView();
  const params = new URLSearchParams(location.search);
  if (params.get('auth') === 'ok') state.active = params.get('accountId');
  try {
    const health = await requestJson('/api/health').catch(() => null);
    const forceBrowser = params.get('mode') === 'cloudflare' || health?.mode === 'cloudflare';
    const localBootstrap = forceBrowser ? null : await requestJson('/api/bootstrap').catch(() => null);
    if (!localBootstrap) {
      const { realm = 'asia', hasAppId = false } = health ?? {};
      clientStore = createClientStore({ realm, hasAppId });
      api = clientStore.api;
    }
    await loadBootstrap(localBootstrap);
    if (clientStore) updateCatalog(await clientStore.catalogSnapshot());
    render();
    backfillShipStats().catch(() => {});
    const sharing = importShareFromHash();
    updateCatalog(await api('/api/encyclopedia'));
    render();
    watchCatalog();
    await sharing;
    if (params.get('auth') === 'ok') notify('WG 精确港口已同步');
    else if (params.get('auth') === 'error') {
      openAccounts();
      notify(params.get('message') ?? 'WG 登录未完成', { error: true });
    }
  } catch (error) {
    errorNotice(error);
  } finally {
    if (params.has('auth')) {
      const url = new URL(location.href);
      for (const key of ['auth', 'accountId', 'message']) url.searchParams.delete(key);
      history.replaceState(null, '', url);
    }
  }
}

initialize();
