import { db } from './connection.js';

const settingCache = new Map();
let settingCacheAt = 0;
const SETTING_CACHE_TTL = 5000; // 5 detik, cukup untuk 1 execution flow

function refreshSettingCache() {
  settingCacheAt = Date.now();
  const rows = db.prepare('SELECT key, value FROM settings').all();
  settingCache.clear();
  for (const row of rows) settingCache.set(row.key, row.value);
}

function getCachedSetting(key) {
  if (Date.now() - settingCacheAt > SETTING_CACHE_TTL || !settingCache.size) {
    refreshSettingCache();
  }
  return settingCache.get(key);
}

/** Invalidate setting cache (call after setSetting / strategy update) */
export function invalidateSettingCache() {
  settingCacheAt = 0;
  settingCache.clear();
}

export function setting(key, fallback = '') {
  const val = getCachedSetting(key);
  return val !== undefined ? val : fallback;
}

export function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
  invalidateSettingCache();
}

export function boolSetting(key, fallback = false) {
  const value = setting(key, fallback ? 'true' : 'false');
  return value === 'true' || value === '1' || value === 'yes';
}

export function numSetting(key, fallback = 0) {
  const value = Number(setting(key, String(fallback)));
  return Number.isFinite(value) ? value : fallback;
}

const strategyCache = { id: null, config: null, at: 0 };
const strategyByIdCache = new Map();

export function activeStrategy() {
  if (strategyCache.config && Date.now() - strategyCache.at < 5000) return strategyCache.config;
  const row = db.prepare('SELECT * FROM strategies WHERE enabled = 1 LIMIT 1').get();
  if (!row) {
    const fallback = strategyById('sniper');
    if (fallback) return fallback;
    return defaultStrategy();
  }
  const config = { id: row.id, name: row.name, ...JSON.parse(row.config_json) };
  strategyCache.id = row.id;
  strategyCache.config = config;
  strategyCache.at = Date.now();
  return config;
}

export function strategyById(id) {
  const cached = strategyByIdCache.get(id);
  if (cached && Date.now() - cached.at < 30_000) return cached.config;
  const row = db.prepare('SELECT * FROM strategies WHERE id = ?').get(id);
  if (!row) return null;
  const config = { id: row.id, name: row.name, ...JSON.parse(row.config_json) };
  strategyByIdCache.set(id, { config, at: Date.now() });
  return config;
}

export function allStrategies() {
  return db.prepare('SELECT * FROM strategies ORDER BY id').all().map(row => ({
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    ...JSON.parse(row.config_json),
  }));
}

export function setActiveStrategy(id) {
  const row = db.prepare('SELECT id FROM strategies WHERE id = ?').get(id);
  if (!row) return false;
  db.prepare('UPDATE strategies SET enabled = 0').run();
  db.prepare('UPDATE strategies SET enabled = 1 WHERE id = ?').run(id);
  strategyCache.config = null;
  strategyCache.at = 0;
  invalidateSettingCache();
  return true;
}

export function updateStrategyConfig(id, config) {
  db.prepare('UPDATE strategies SET config_json = ? WHERE id = ?').run(JSON.stringify(config), id);
  if (strategyCache.id === id) {
    strategyCache.config = null;
    strategyCache.at = 0;
  }
  invalidateSettingCache();
}

export function strategySetting(key, fallback) {
  const strat = activeStrategy();
  if (strat[key] !== undefined && strat[key] !== null) return strat[key];
  return numSetting(key, fallback);
}

function defaultStrategy() {
  return {
    id: 'sniper', name: 'Sniper',
    entry_mode: 'immediate', min_source_count: 2, require_fee_claim: true,
    token_age_max_ms: 3600000, min_mcap_usd: 7000, max_mcap_usd: 200000, min_liquidity_usd: 0,
    min_fee_claim_sol: 0.5, min_gmgn_total_fee_sol: 10, min_holders: 0,
    max_top20_holder_percent: 100, min_saved_wallet_holders: 0, max_ath_distance_pct: 0,
    min_graduated_volume_usd: 0, trending_min_volume_usd: 0, trending_min_swaps: 0,
    trending_max_rug_ratio: 0.3, trending_max_bundler_rate: 0.5,
    position_size_sol: 0.1, max_open_positions: 3,
    tp_percent: 50, sl_percent: -25, trailing_enabled: true, trailing_percent: 20,
    partial_tp: false, partial_tp_at_percent: 0, partial_tp_sell_percent: 0,
    max_hold_ms: 0, use_llm: true, llm_min_confidence: 50,
  };
}
