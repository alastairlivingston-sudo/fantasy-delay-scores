// localStorage persistence: config, watched-game sets, delay snapshots.

const CONFIG_KEY = 'sss:config';
const SNAP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SNAP_MAX_COUNT = 1440;

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}
function write(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}

export function loadConfig() {
  const config = read(CONFIG_KEY, {
    username: 'AlastairL', userId: null, leagueId: null,
    season: null, week: null, weekAsOf: null,
    mode: 'watched', delayMinutes: 2, modeConfirmed: false,
    defaultLeagueId: null, defaultSeason: null,
    defaultMode: null, defaultDelayMinutes: null,
    // [{id, name, season, teams}] — the account's leagues, cached so the menu's
    // league dropdown is populated before any network call comes back.
    leagues: [],
    watched: {}, // {"<leagueId>:<week>": {gameKey: true}}
  });
  // Live mode was removed; anyone with it stored falls back to watched.
  if (config.mode === 'live') config.mode = 'watched';
  return config;
}
// Settings and watched ticks outrank recordings: if storage is full, drop the
// recordings (the server has its own copy) rather than silently lose a tick.
export function saveConfig(config) {
  if (write(CONFIG_KEY, config)) return;
  dropSnapshots(() => true);
  write(CONFIG_KEY, config);
}

/* --- watched games ---
 * Keyed by SEASON+WEEK, not by league: "I watched SF @ LAR" is a fact about
 * you, not about one of your leagues, so ticking it once counts everywhere.
 * (Season is part of the key because week 1 of 2025 and of 2026 are different
 * games — the old per-league key had no season in it and would have collided
 * when browsing a past season.)
 */

const watchedKey = (season, week) => `${season}:${week}`;
const legacyWatchedKey = (leagueId, week) => `${leagueId}:${week}`;

export function watchedFor(config, season, week) {
  return config.watched[watchedKey(season, week)] || {};
}

export function setWatched(config, season, week, gameKey, isWatched) {
  const key = watchedKey(season, week);
  const set = { ...(config.watched[key] || {}) };
  if (isWatched) set[gameKey] = true; else delete set[gameKey];
  config.watched[key] = set;
  saveConfig(config);
}

/**
 * Fold a pre-existing per-league tick set into the shared season+week one, so
 * upgrading doesn't silently drop ticks the viewer already made. Idempotent:
 * the legacy entry is removed once merged. Returns true if anything moved.
 */
export function adoptLegacyWatched(config, season, week, leagueId) {
  const legacy = config.watched[legacyWatchedKey(leagueId, week)];
  if (!legacy || !Object.keys(legacy).length) return false;
  const key = watchedKey(season, week);
  config.watched[key] = { ...legacy, ...(config.watched[key] || {}) };
  delete config.watched[legacyWatchedKey(leagueId, week)];
  saveConfig(config);
  return true;
}

/* --- locked custom opponents (weeks 16-17, see js/matchups.js) ---
 * {"<leagueId>:<week>": rosterId | null}. Keyed by league id, which Sleeper
 * issues afresh each season. Week 17 inherits week 16's pick, since the legs
 * are normally against the same team; null means "explicitly nobody", so
 * clearing week 17 doesn't fall back to the inherited one.
 */

export function customOpponentFor(config, leagueId, week) {
  const picks = config.customOpponents || {};
  const own = picks[`${leagueId}:${week}`];
  if (own !== undefined) return own;
  return week === 17 ? picks[`${leagueId}:16`] ?? null : null;
}

export function setCustomOpponent(config, leagueId, week, rosterId) {
  config.customOpponents = {
    ...(config.customOpponents || {}), [`${leagueId}:${week}`]: rosterId,
  };
  saveConfig(config);
}

/* --- manual-refresh allowance (see js/quota.js for the week maths) --- */

const REFRESH_KEY = 'sss:refresh-quota';

export function loadRefreshQuota() { return read(REFRESH_KEY, null); }
export function saveRefreshQuota(quota) { write(REFRESH_KEY, quota); }

const SNAP_PREFIX = 'sss:snap:';

function dropSnapshots(shouldDrop) {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
    for (const k of keys) {
      if (k?.startsWith(SNAP_PREFIX) && shouldDrop(read(k, []))) localStorage.removeItem(k);
    }
  } catch { /* storage blocked */ }
}

/**
 * Clear recordings from weeks that are over. Each league+week has its own key
 * and nothing revisits an old one, so without this they pile up all season
 * until storage is full and nothing at all can be saved.
 */
export function pruneOldSnapshots(now = Date.now()) {
  dropSnapshots((snaps) => !(snaps.at?.(-1)?.t >= now - SNAP_MAX_AGE_MS));
}

const snapKey = (leagueId, week) => `${SNAP_PREFIX}${leagueId}:${week}`;

export function loadSnapshots(leagueId, week) {
  return read(snapKey(leagueId, week), []);
}

export function appendSnapshot(leagueId, week, snapshot) {
  const cutoff = Date.now() - SNAP_MAX_AGE_MS;
  const snaps = loadSnapshots(leagueId, week).filter((s) => s.t >= cutoff);
  snaps.push(snapshot);
  // A full day of samples can exceed what the browser allows by itself. Shed
  // the oldest half until it fits, so recording carries on.
  let keep = snaps.slice(-SNAP_MAX_COUNT);
  while (!write(snapKey(leagueId, week), keep) && keep.length > 1) {
    keep = keep.slice(Math.ceil(keep.length / 2));
  }
  return keep;
}
