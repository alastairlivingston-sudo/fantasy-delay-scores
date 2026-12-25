// UI controller. All rendered numbers come from gate.js output (never raw).

import * as api from './api.js';
import * as store from './state.js';
import { gateMatchup, visibleSnapshots } from './gate.js';
import { mergeSnapshots } from './snapshots.js';
import { projectedFinal, scoreProjection, winProbability } from './project.js';
import { buildFeed } from './newsflash.js';
import { startRecorder } from './recorder.js';
import {
  browseSeasonWeek, chooseDefaultWeek, followWeek, successorLeague, weekForSeason, weekOptions,
} from './weeks.js';
import { quotaState, spendRefresh, resetsAt, WEEKLY_REFRESH_LIMIT } from './quota.js';
import { isHighlightForGame } from './youtube.js';
import {
  applyCustomOpponent, buildMatchups, canPickOpponent, leagueStarters, opponentChoices,
} from './matchups.js';

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

store.pruneOldSnapshots();
const config = store.loadConfig();
let data = null; // {league, games, matchups, playerMeta, playerGames, projections, slots, ...}
let stopRecorder = null;
let activeTab = 'matchup';
// Which of the league's matchups the matchup tab is showing. 0 is always your
// own (buildMatchups sorts it first), so a league or week change resets to it.
let matchupIndex = 0;
let nflState = null; // Sleeper's /state/nfl, cached so a league switch can re-derive the week

/* ---------------- setup flow ---------------- */

function showLoading(on) { $('#loading').hidden = !on; }
function fail(msg) { const e = $('#setup-error'); e.textContent = msg; e.hidden = false; }

// Every league on the account, newest season first, in the compact shape the
// drawer's dropdown and the setup list both render from (and that gets cached
// in config, so the dropdown is populated before any network call returns).
async function fetchLeagues(userId, nfl) {
  // In-season: only the active season's leagues exist. Off/pre-season:
  // show both the upcoming season's leagues (may be mid-draft) and last
  // season's (for browsing), since a brand-new league only exists in one.
  const currentSeason = Number(nfl.season);
  const seasons = nfl.season_type === 'regular' || nfl.season_type === 'post'
    ? [currentSeason]
    : [currentSeason, Number(nfl.previous_season)];
  const lists = await Promise.all(seasons.map((s) => api.getLeagues(userId, s)));
  return lists.flat()
    .sort((a, b) => Number(b.season) - Number(a.season) || a.name.localeCompare(b.name))
    .map((lg) => ({
      id: lg.league_id, name: lg.name, season: Number(lg.season), teams: lg.total_rosters,
      previousId: lg.previous_league_id || null,
    }));
}

// Open a league. The week carries over between leagues in the same season
// (they share the NFL calendar) and is re-derived only when the season changes.
function selectLeague(lg, { pickMode = false } = {}) {
  config.leagueId = lg.id;
  // Repaint the header now rather than after loadWeek's round trip, so the tap
  // visibly does something instead of sitting under a "Loading…" overlay.
  $('#league-name').textContent = lg.name;
  if (lg.season !== config.season || !config.week) {
    config.season = lg.season;
    config.week = nflState ? weekForSeason(nflState, lg.season) : 1;
  }
  if (pickMode) config.modeConfirmed = false;
  store.saveConfig(config);
  enterMain();
}

async function connect(usernameArg) {
  const username = (usernameArg ?? $('#username').value).trim();
  if (!username) return;
  showLoading(true);
  $('#setup-error').hidden = true;
  try {
    const [user, nfl] = await Promise.all([api.getUser(username), api.getNflState()]);
    if (!user?.user_id) throw new Error('User not found');
    nflState = nfl;
    config.username = username;
    config.userId = user.user_id;

    const leagues = await fetchLeagues(user.user_id, nfl);
    if (!leagues.length) {
      store.saveConfig(config);
      return fail(`No leagues found for ${username}.`);
    }
    config.leagues = leagues;
    store.saveConfig(config);

    const list = $('#setup-leagues');
    list.replaceChildren();
    for (const lg of leagues) {
      const b = el('button');
      b.append(el('span', null, lg.name), el('span', 'meta', `${lg.teams} teams · ${lg.season}`));
      b.onclick = () => selectLeague(lg, { pickMode: true });
      list.append(b);
    }
  } catch (err) {
    fail(`Could not connect: ${err.message}`);
  } finally {
    showLoading(false);
  }
}

// Keep the drawer's league list current (a new league joined mid-season, a
// renamed one). Runs in the background after a load — a failure just leaves
// the cached list in place, so the dropdown always works offline-ish.
async function refreshLeagueList() {
  if (!config.userId || !nflState) return;
  try {
    const leagues = await fetchLeagues(config.userId, nflState);
    if (!leagues.length) return;
    config.leagues = leagues;
    store.saveConfig(config);
    renderLeagueLists();
  } catch { /* keep the cached list */ }
}

function showSetup() {
  stopRecorder?.();
  $('#view-main').hidden = true;
  $('#view-mode').hidden = true;
  $('#view-highlights').hidden = true;
  $('#view-setup').hidden = false;
  $('#username').value = config.username || '';
}

function updateModeChoiceUI() {
  document.querySelectorAll('#mode-choices button').forEach((b) =>
    b.classList.toggle('active', b.dataset.mode === config.mode));
  $('#mode-delay-controls').hidden = config.mode !== 'delay';
  $('#mode-delay-select').value = String(config.delayMinutes);
}

function showModeChoice() {
  $('#view-setup').hidden = true;
  $('#view-main').hidden = true;
  $('#view-highlights').hidden = true;
  $('#view-mode').hidden = false;
  updateModeChoiceUI();
}

/* ---------------- data loading ---------------- */

// Once a new season's games begin, carry the open league and the saved default
// over to this year's version of them. Until then last season stays open, so
// there's something to look at all summer. A failed lookup retries next launch.
async function followSeason(nfl) {
  const season = Number(nfl.season);
  const behind = (s) => s && s < season;
  if (nfl.season_type !== 'regular' || !config.userId
    || !(behind(config.season) || behind(config.defaultSeason))) return;
  const known = config.leagues || [];
  const leagues = await fetchLeagues(config.userId, nfl).catch(() => null);
  if (!leagues?.length) return;
  const next = (id, from) => (behind(from) ? successorLeague(leagues,
    { id, season: from, name: known.find((l) => l.id === id)?.name }) : null);

  const open = next(config.leagueId, config.season);
  if (open) Object.assign(config, { leagueId: open.id, season: open.season, week: null });
  const def = next(config.defaultLeagueId, config.defaultSeason);
  if (def) Object.assign(config, { defaultLeagueId: def.id, defaultSeason: def.season });
  // Keep the old list while something still has to be matched by name.
  if (!behind(config.season) && !behind(config.defaultSeason)) config.leagues = leagues;
}

// Bring the saved league and week up to date (see followSeason, followWeek).
// True if either moved. A failed lookup keeps what was saved rather than
// blocking the load.
async function followCurrentWeek() {
  const nfl = await api.getNflState().catch(() => null);
  if (!nfl) { config.week ||= 1; return false; }
  nflState = nfl;
  const before = `${config.leagueId}:${config.week}`;
  await followSeason(nfl);
  Object.assign(config, followWeek(config, nfl));
  store.saveConfig(config);
  return `${config.leagueId}:${config.week}` !== before;
}

function scoreStarters(pids, playerMeta, league) {
  return Object.fromEntries(pids.map((pid) =>
    [pid, scoreProjection(playerMeta[pid]?.stats, league.scoring_settings)]));
}

// Move points, lineups and game clocks on TOGETHER. A live projection is
// actual + unplayed share, so a fresh clock beside stale points would shrink
// it for no reason. Still raw data: gate.js decides what of it is shown.
function applyLive(rows, games) {
  if (!rows?.length || !games?.length) return;
  for (const m of data.sleeperMatchups) {
    for (const side of [m.a, m.b]) {
      const row = side && rows.find((r) => r.roster_id === side.roster_id);
      // In place: a locked custom opponent shares this same side object.
      if (row) Object.assign(side, { starters: row.starters, players_points: row.players_points });
    }
  }
  data.games = [...games].sort((a, b) => new Date(a.date) - new Date(b.date));
  remapStarters();
}

function remapStarters() {
  const pids = leagueStarters(data.sleeperMatchups);
  data.playerGames = api.mapPlayersToGames(pids, data.playerMeta, data.games);
  data.projections = scoreStarters(pids, data.playerMeta, data.league);
}

// Pre-game projections move with injury news. Once a game kicks off its
// players keep the projection they had: a later change could hint at what
// happened in a game you haven't watched.
const PROJECTIONS_MAX_AGE_MS = 15 * 60_000; // ~2 MB of JSON, so not every tick

function applyProjections(fresh) {
  const started = new Set(data.games.filter((g) => g.state !== 'pre')
    .flatMap((g) => [g.away, g.home]));
  for (const [pid, meta] of Object.entries(fresh)) {
    const old = data.playerMeta[pid];
    if (!old || !started.has(old.team)) data.playerMeta[pid] = meta;
  }
  data.projectionsAt = Date.now();
  remapStarters();
}

async function loadWeek() {
  showLoading(true);
  try {
    const { leagueId, season, week } = config;
    const [league, rosters, users, matchups, playerMeta, games, nfl] = await Promise.all([
      api.getLeague(leagueId),
      api.getRosters(leagueId),
      api.getLeagueUsers(leagueId),
      api.getMatchups(leagueId, week),
      api.getProjections(season, week),
      api.getScoreboard(season, week),
      api.getNflState().catch(() => nflState), // only needed to re-derive a week
    ]);
    if (nfl) nflState = nfl;

    // Games sorted by kickoff so the list reads chronologically.
    games.sort((a, b) => new Date(a.date) - new Date(b.date));

    // Server-recorded snapshots + resolved highlights (null when unavailable)
    const [remote, highlights] = await Promise.all([
      api.getRemoteSnapshots(leagueId, season, week),
      api.getRemoteHighlights(season, week),
    ]);

    const myRoster = rosters.find((r) => r.owner_id === config.userId) || rosters[0];
    const mySide = matchups.find((m) => m.roster_id === myRoster.roster_id);
    const nameOf = (side) => {
      if (!side) return undefined; // no opponent; the scorecard renders "—"
      const r = rosters.find((x) => x.roster_id === side?.roster_id);
      const u = users.find((x) => x.user_id === r?.owner_id);
      return u?.metadata?.team_name || u?.display_name || `Roster ${side?.roster_id}`;
    };

    // Every matchup in the league, yours first — the arrows flick through
    // these. Projections and player→game mapping now have to cover the whole
    // league, since any pair can end up on screen.
    const pairs = buildMatchups(matchups, mySide, nameOf);
    const allStarters = leagueStarters(pairs);
    const playerGames = api.mapPlayersToGames(allStarters, playerMeta, games);

    matchupIndex = 0;
    data = {
      league, games, playerMeta,
      sleeperMatchups: pairs, // as Sleeper pairs them, before any custom opponent
      matchups: applyCustomOpponent(
        pairs, week, store.customOpponentFor(config, leagueId, week)),
      playerGames,
      projections: scoreStarters(allStarters, playerMeta, league),
      projectionsAt: Date.now(),
      remoteSnapshots: remote?.snapshots || [],
      highlights: highlights?.videos || {},
      highlightsCheckedAt: highlights?.checkedAt || null,
      slots: (league.roster_positions || []).filter((p) => p !== 'BN'),
    };

    // Ticks made before they became shared across leagues live under a
    // per-league key; fold them in the first time we load that league+week.
    store.adoptLegacyWatched(config, season, week, leagueId);

    stopRecorder?.();
    let ticks = 0;
    stopRecorder = startRecorder({
      leagueId, season, week,
      onSnapshot: async ({ matchups: rows, games: latest }) => {
        applyLive(rows, latest);
        // Every 5th local tick (~5 min), also pull what the server has moved
        // on: recorded snapshots, game states, newly-resolved highlights.
        if (++ticks % 5 === 0) await refreshServerData();
        render();
      },
    });
    render();
    refreshLeagueList();
    autoCheckIfStale();
  } catch (err) {
    alert(`Failed to load: ${err.message}`);
    showSetup();
  } finally {
    showLoading(false);
  }
}

// Re-pull the parts of the week that move under an open tab: server-recorded
// snapshots, ESPN game states, and resolved highlight links. Without this, a
// tab left open (or a home-screen app resumed from the background) kept
// rendering whatever the initial load fetched — so a highlight the recorder
// resolved an hour ago stayed invisible until a full reload.
let refreshing = null;
function refreshServerData() {
  if (!data || refreshing) return refreshing || Promise.resolve();
  const { leagueId, season, week } = config;
  refreshing = (async () => {
    const projectionsDue = Date.now() - data.projectionsAt > PROJECTIONS_MAX_AGE_MS;
    const [remote, highlights, games, rows, projections] = await Promise.all([
      api.getRemoteSnapshots(leagueId, season, week),
      api.getRemoteHighlights(season, week),
      api.getScoreboard(season, week).catch(() => null), // transient; keep the old list
      api.getMatchups(leagueId, week).catch(() => null),
      projectionsDue ? api.getProjections(season, week).catch(() => null) : null,
    ]);
    // A league or week switch may have landed while these were in flight.
    if (config.leagueId !== leagueId || config.season !== season || config.week !== week) return;
    if (remote) data.remoteSnapshots = remote.snapshots;
    if (highlights) {
      data.highlights = highlights.videos || {};
      data.highlightsCheckedAt = highlights.checkedAt || null;
    }
    applyLive(rows, games);
    if (projections) applyProjections(projections);
  })().catch(() => { /* transient network; the next tick retries */ })
    .finally(() => { refreshing = null; });
  return refreshing;
}

/* ---------------- the league's matchups ---------------- */

/** The matchup currently on screen, with the index kept inside the list. */
function currentMatchup() {
  const list = data?.matchups || [];
  if (!list.length) return null;
  matchupIndex = Math.min(Math.max(matchupIndex, 0), list.length - 1);
  return list[matchupIndex];
}

/* ---------------- rendering ---------------- */

function buildCtx() {
  return {
    mode: config.mode,
    playerGames: data.playerGames,
    watched: store.watchedFor(config, config.season, config.week),
    gameStates: Object.fromEntries(
      data.games.map((g) => [g.gameKey, { state: g.state, progress: g.progress }])),
    snapshots: mergeSnapshots(
      data.remoteSnapshots,
      store.loadSnapshots(config.leagueId, config.week)),
    now: Date.now(),
    delayMs: config.delayMinutes * 60_000,
  };
}

function render() {
  if (!data) return;
  $('#view-setup').hidden = true;
  $('#view-mode').hidden = true;
  $('#view-highlights').hidden = true;
  $('#view-main').hidden = false;
  $('#league-name').textContent = data.league.name;
  renderLeagueLists();
  renderWeekSelect();
  renderModeSwitch();
  renderModeIndicator();
  renderDefaultHint();
  renderBottomNav();

  const ctx = buildCtx();
  const view = currentMatchup();
  const gated = gateMatchup(view?.a || {}, view?.b || {}, ctx);
  // A league/week with no matchup for you (e.g. a season that hasn't started,
  // or a pre-draft league) has no roster to show — say so instead of rendering
  // an empty "Roster undefined · 0.00" card.
  const hasMatchup = Boolean(view?.a || view?.b);
  renderWeekBar();
  renderMatchupNav();
  renderCustomOpponent(view);
  $('#no-matchup').hidden = hasMatchup;
  $('#scorecard').hidden = !hasMatchup;
  $('#winprob').hidden = !hasMatchup;
  $('#starters').hidden = !hasMatchup;
  if (hasMatchup) {
    renderNotice(gated.me.notice);
    renderScorecard(gated, view);
    renderStarters(gated);
  } else {
    $('#notice').hidden = true;
    $('#no-matchup').textContent =
      `No matchup found for Week ${config.week} in ${data.league.name}. `
      + `This league may not have started for ${config.season} yet — pick another week or league from the ☰ menu.`;
  }
  renderGames();
  renderNews(ctx);
  $('#tab-matchup').hidden = activeTab !== 'matchup';
  $('#tab-games').hidden = activeTab !== 'games';
  $('#tab-news').hidden = activeTab !== 'news';
}

// Second bottom-nav tab depends on mode: highlights (watched) vs news (delay).
function renderBottomNav() {
  const showNews = config.mode === 'delay';
  $('.bottom-nav [data-tab="games"]').hidden = showNews;
  $('.bottom-nav [data-tab="news"]').hidden = !showNews;
  // Keep activeTab valid for the mode.
  if (showNews && activeTab === 'games') activeTab = 'news';
  if (!showNews && activeTab === 'news') activeTab = 'games';
  document.querySelectorAll('.bottom-nav button').forEach((b) =>
    b.classList.toggle('active', b.dataset.tab === activeTab));
}

// Arrows across the league's other matchups, Sleeper-style. Everything they
// show is gated by the same ctx as your own matchup, so another team's players
// are hidden or delayed on exactly the terms yours are — flicking through the
// league can't show you a score your mode wouldn't.
function renderMatchupNav() {
  const list = data?.matchups || [];
  const nav = $('#matchup-nav');
  // A one-matchup league (or a week with no pairings) has nothing to flick to.
  nav.hidden = list.length < 2;
  if (nav.hidden) return;
  const view = currentMatchup();
  const label = $('#matchup-label');
  label.textContent = view?.mine
    ? 'Your matchup'
    : `${view?.aName || '—'} vs ${view?.bName || '—'}`;
  // Tapping the label is the way back to your own matchup from anywhere.
  label.classList.toggle('is-mine', Boolean(view?.mine));
  $('#matchup-count').textContent = `${matchupIndex + 1} / ${list.length}`;
}

function stepMatchup(delta) {
  const n = data?.matchups?.length || 0;
  if (n < 2) return;
  // Wraps: on a phone, running into a dead end at either end is worse than
  // looping round.
  matchupIndex = (matchupIndex + delta + n) % n;
  render();
}

function goToMyMatchup() {
  const i = (data?.matchups || []).findIndex((m) => m.mine);
  if (i < 0 || i === matchupIndex) return;
  matchupIndex = i;
  render();
}

// Weeks 16-17 only, and only when Sleeper gives you no opponent: pick one by
// hand. Tapping a team locks it (it survives reloads); Change reopens the list.
function renderCustomOpponent(view) {
  const box = $('#custom-opponent');
  box.hidden = !view?.mine || !canPickOpponent(data.sleeperMatchups, config.week);
  if (box.hidden) return;
  $('#custom-opponent-text').textContent = view.custom
    ? '🔒 Opponent locked by you' : `No Sleeper matchup for Week ${config.week}`;
  $('#btn-custom-opponent').textContent = view.custom ? 'Change' : 'Choose opponent';
}

function openOpponentSheet() {
  const locked = data.matchups.find((m) => m.custom)?.b.roster_id ?? null;
  const list = $('#opponent-sheet-list');
  list.replaceChildren();
  const add = (name, rosterId) => {
    const b = el('button', rosterId === locked ? 'active' : null, name);
    b.onclick = () => lockOpponent(rosterId);
    list.append(b);
  };
  for (const c of opponentChoices(data.sleeperMatchups)) add(c.name, c.rosterId);
  if (locked !== null) add('No opponent', null);
  $('#opponent-sheet').hidden = false;
}

function closeOpponentSheet() { $('#opponent-sheet').hidden = true; }

function lockOpponent(rosterId) {
  store.setCustomOpponent(config, config.leagueId, config.week, rosterId);
  data.matchups = applyCustomOpponent(data.sleeperMatchups, config.week, rosterId);
  matchupIndex = 0;
  closeOpponentSheet();
  flashSaved(rosterId === null ? 'Opponent cleared' : 'Opponent locked');
  render();
}

// Switching league used to mean: tap ☰, find the League row, open a native
// <select>, spin its wheel, confirm, close the drawer. Five interactions and a
// menu you had to know about. It's now a tap on the league name in the header
// and a tap on the league — the same list also replaces the drawer's dropdown,
// so whichever way you go at it, a league is one tap once you can see it.
const LEAGUE_LISTS = ['#league-sheet-list', '#league-drawer-list'];

function leagueOptions() {
  const known = config.leagues || [];
  // The active league always appears, even when the cached list is stale or
  // predates it — otherwise the list would omit the league you're looking at.
  return known.some((l) => l.id === config.leagueId) ? known : [
    { id: config.leagueId, season: config.season, name: data?.league?.name || 'Current league' },
    ...known,
  ];
}

function renderLeagueLists() {
  const options = leagueOptions();
  for (const sel of LEAGUE_LISTS) {
    const box = $(sel);
    if (!box) continue;
    box.replaceChildren();
    for (const lg of options) {
      const b = el('button');
      b.append(el('span', null, lg.name),
        el('span', 'meta', lg.teams ? `${lg.teams} teams · ${lg.season}` : String(lg.season)));
      b.classList.toggle('active', lg.id === config.leagueId);
      b.onclick = () => {
        closeLeagueSheet();
        closeDrawer();
        if (lg.id !== config.leagueId) selectLeague(lg);
      };
      box.append(b);
    }
  }
  $('#league-hint').textContent = options.length > 1
    ? 'Switch any time — your week and spoiler mode carry over.'
    : 'The only league on this Sleeper account.';
  // With one league the header name is just a title, so don't dress it as a
  // control that does nothing.
  $('#btn-league').classList.toggle('single', options.length < 2);
}

function renderWeekSelect() {
  const sel = $('#week-select');
  if (sel.options.length !== 18) {
    sel.replaceChildren();
    for (let w = 1; w <= 18; w++) sel.append(new Option(`Week ${w}`, w));
  }
  sel.value = String(config.week);
}

// The week is otherwise only visible in the menu, so say when it isn't the
// current one, with one tap to get there.
function renderWeekBar() {
  const current = nflState ? weekForSeason(nflState, config.season) : config.week;
  $('#week-bar').hidden = config.week === current;
  $('#week-bar-text').textContent = `Viewing Week ${config.week}`;
  $('#btn-current-week').textContent = `Go to Week ${current}`;
  $('#btn-current-week').onclick = () => goToWeek(current);
}

function goToWeek(week) {
  config.week = week;
  store.saveConfig(config);
  loadWeek();
}

function renderModeSwitch() {
  document.querySelectorAll('.mode-switch button').forEach((b) =>
    b.classList.toggle('active', b.dataset.mode === config.mode));
  $('#delay-controls').hidden = config.mode !== 'delay';
  $('#delay-select').value = String(config.delayMinutes);
}

function renderModeIndicator() {
  $('#mode-indicator').textContent = config.mode === 'delay'
    ? `Delay ${config.delayMinutes}m` : 'Watched';
}

function renderDefaultHint() {
  const isDefault = config.defaultLeagueId === config.leagueId
    && config.defaultMode === config.mode
    && (config.mode !== 'delay' || config.defaultDelayMinutes === config.delayMinutes);
  const btn = $('#btn-set-default');
  btn.disabled = isDefault;
  $('#default-hint').textContent = isDefault
    ? 'This league + mode opens by default.'
    : 'Opens straight into this league + mode on launch.';
}

function renderNotice(notice) {
  const n = $('#notice');
  if (config.mode === 'delay' && notice?.code === 'recording-too-new') {
    n.textContent = notice.availableAt
      ? `Recording started recently — your ${config.delayMinutes}-min delayed view begins at ${new Date(notice.availableAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Keep the app open while you watch.`
      : 'No snapshots recorded yet. Keep the app open from kickoff and the delayed view will fill in.';
    n.hidden = false;
  } else if (config.mode === 'watched') {
    n.textContent = 'Only ticked games count. Tick games you’ve watched in the Games tab.';
    n.hidden = false;
  } else {
    n.hidden = true;
  }
}

function renderScorecard(gated, view) {
  const { winProb, myExpected, oppExpected } =
    winProbability(gated.me.players, gated.opp.players, data.projections);

  const card = $('#scorecard');
  card.replaceChildren();
  const side = (name, total, projected) => {
    const d = el('div', 'team');
    // A bye week (or a league with no opponent assigned yet) has no second team.
    d.append(el('div', 'team-name', name || '—'), el('div', 'team-pts', total.toFixed(2)),
      el('div', 'team-proj', `proj ${projected.toFixed(2)}`));
    return d;
  };
  card.append(side(view?.aName, gated.me.total, myExpected), el('div', 'vs', 'vs'), side(view?.bName, gated.opp.total, oppExpected));

  const wp = $('#winprob');
  wp.replaceChildren();
  const bar = el('div', 'bar');
  const fill = el('div');
  fill.style.width = `${Math.round(winProb * 100)}%`;
  bar.append(fill);
  const label = el('div', 'label');
  // The bar is always the LEFT team's chance. On your own matchup that's you,
  // so "Win chance" is unambiguous; on another matchup it has to say whose.
  const chance = `${Math.round(winProb * 100)}%`;
  label.append(
    el('span', 'wp-chance', view?.mine === false
      ? `${view.aName} ${chance}` : `Win chance ${chance}`),
  );
  wp.append(bar, label);
}

function playerCell(p, meta, right) {
  const d = el('div', `p${right ? ' right' : ''}`);
  // One side can have fewer starters than the other — a bye week, an
  // odd-sized league, or no opponent assigned for the week yet. Render a blank
  // cell for the missing slot: reading p.pid here used to throw, which took
  // the whole view down with a "Failed to load" alert.
  if (!p) {
    d.append(el('div', 'n', '—'), el('div', 'g hidden-pts', 'no opponent'));
    return d;
  }
  const name = meta?.name || (p.pid === '0' ? 'Empty' : p.pid);
  // "Matthew Stafford" → "M. Stafford" so names fit narrow screens (not DEFs)
  const short = meta?.position === 'DEF' ? name : name.replace(/^(\w)\w+ /, '$1. ');
  d.append(el('div', 'n', short));
  const gameLabel = !p.visible ? 'hidden 🔒'
    : p.state === 'pre' ? (meta?.opponent ? `vs ${meta.opponent}` : '—')
    : p.state === 'post' ? 'Final'
    : `In progress`;
  d.append(el('div', `g${p.visible ? '' : ' hidden-pts'}`, gameLabel));
  return d;
}

// A starter's points cell. "0.0" and "yet to play" are both zero but mean
// opposite things when you're scanning a roster, so a player whose game hasn't
// kicked off reads "—" instead. Once the game is live, 0.0 is a real 0.0.
// (In delay mode "pre" is the state as of your delayed snapshot, so this stays
// spoiler-safe: it can only ever under-report how far along a player is.)
// ESPN can lag Sleeper at kickoff, so a "pre" player who already has points is
// shown them: they're in the total, and the rows have to add up to it.
const yetToPlay = (p) => p.state === 'pre' && p.points === 0;

function pointsText(p) {
  if (!p) return '';
  if (!p.visible) return '••';
  return yetToPlay(p) ? '—' : p.points.toFixed(2);
}

function pointsClass(p) {
  if (!p?.visible) return 'hidden-pts';
  return yetToPlay(p) ? 'to-play' : 'mine';
}

// Actual on top, projection small and grey beneath it, as Sleeper does. The
// projection is the latest one: it moves while the player is live. Once final
// the pre-game number is struck through, because the total now counts the
// actual instead.
function pointsCell(p) {
  const d = el('div', 'score');
  d.append(el('span', pointsClass(p), pointsText(p)));
  if (!p || p.pid === '0') return d;
  const done = p.state === 'post';
  const proj = done ? data.projections[p.pid] ?? 0 : projectedFinal(p, data.projections);
  d.append(el(done ? 's' : 'span', 'proj', proj.toFixed(2)));
  return d;
}

function renderStarters(gated) {
  const wrap = $('#starters');
  wrap.replaceChildren(el('p', 'hint', 'Large = actual points · small grey = projected'));
  const n = Math.max(gated.me.players.length, gated.opp.players.length);
  for (let i = 0; i < n; i++) {
    const mine = gated.me.players[i];
    const theirs = gated.opp.players[i];
    const row = el('div', 'row');
    row.append(playerCell(mine, data.playerMeta[mine?.pid], false));
    const pts = el('div', 'pts');
    pts.append(pointsCell(mine), pointsCell(theirs));
    const slot = el('div', 'slot', data.slots[i] || 'FLX');
    row.prepend(slot);
    row.append(pts, playerCell(theirs, data.playerMeta[theirs?.pid], true));
    wrap.append(row);
  }
}

function relativeTime(when) {
  const mins = Math.round((Date.now() - new Date(when).getTime()) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 60 * 36) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / (60 * 24))}d ago`;
}

// How long ago the recorder last looked for this week's highlights. It has to
// carry its AGE, not just a clock time: a stalled recorder rendered as
// "09:17 AM" reads exactly like this morning even when it's two days old.
const STALE_CHECK_MS = 3 * 60 * 60_000;

function renderChecked(node, when) {
  if (!when) {
    node.textContent = `Highlights haven’t been checked for this week yet.${quotaSuffix()}`;
    node.classList.remove('stale');
    return;
  }
  const d = new Date(when);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const stamp = d.toDateString() === new Date().toDateString() ? time
    : `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}, ${time}`;
  node.textContent = `Highlights last checked: ${stamp} (${relativeTime(when)})${quotaSuffix()}`;
  node.classList.toggle('stale', Date.now() - d.getTime() > STALE_CHECK_MS);
}

let toastTimer = null;
function flashSaved(msg = 'Saved') {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.classList.remove('show'); t.hidden = true; }, 1200);
}

// A game card's spoiler-safe info line: kickoff time (never a score) · matchup.
// Deliberately NO live/final status: "still Live" an hour after it should have
// ended is itself a spoiler — it says overtime. Whether a highlight is ready is
// the only progress signal the card gives, and that one is harmless.
// Shared by the league Games tab and the standalone Highlights view.
function gameCardBase(g) {
  const card = el('div', 'game');
  const info = el('div', 'info');
  const kickoff = new Date(g.date).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  const line = el('div', 'matchup-name');
  line.append(el('span', 'kick', kickoff), el('span', null, ` · ${g.away} @ ${g.home}`));
  info.append(line);
  card.append(info);
  return card;
}

// The highlight affordance for a game. Only a resolver-confirmed, full-length
// official upload is ever linked (never a live search — its results page can
// itself show a score); otherwise a non-clickable placeholder.
//
// The stored link is re-checked here against this game's kickoff and teams:
// links resolved before those guards existed can point at last season's meeting
// of the same two teams, and the app should stop showing them immediately
// rather than wait for the next resolver run to clean the file up.
//
// The placeholder says the same thing for every game whatever its state — a
// label that changed at the final whistle would leak exactly what the missing
// status tag was hiding.
function highlightEl(g, video, ctx) {
  if (isHighlightForGame(video, { ...g, season: ctx?.season, week: ctx?.week })) {
    const a = el('a', 'yt', '▶ Highlights');
    a.title = `Posted ${relativeTime(video.publishedAt)}`;
    a.href = `https://www.youtube.com/watch?v=${video.id}`;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  }
  return el('span', 'yt pending', 'No highlight yet');
}

function renderGames() {
  $('#games-hint').textContent = config.mode === 'watched'
    ? 'Tick a game once you’ve watched it — its players then count in your matchup. Games never show live or final status; only whether the highlights are up.'
    : 'Only a confirmed, full-length official NFL highlight is ever linked — never a live search, to avoid spoiling the score. Games never show live or final status: the only thing that changes here is whether the highlights are up.';
  renderChecked($('#highlights-checked'), data.highlightsCheckedAt);
  renderCheckButtons();
  const list = $('#games-list');
  list.replaceChildren();
  const watched = store.watchedFor(config, config.season, config.week);

  for (const g of data.games) {
    const isWatched = Boolean(watched[g.gameKey]);
    const card = gameCardBase(g);
    if (isWatched) card.classList.add('watched');

    const toggle = el('label', 'watch-toggle');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = isWatched;
    cb.onchange = () => {
      store.setWatched(config, config.season, config.week, g.gameKey, cb.checked);
      flashSaved();
      render();
    };
    toggle.append(cb, el('span', 'status', 'seen'));
    card.append(toggle);
    card.append(highlightEl(g, data.highlights[g.gameKey], config));
    list.append(card);
  }
}

/* ---------------- standalone highlights view ---------------- */
// A league-free view of the week's official highlight links. Highlights are
// already league-independent — resolve-highlights.js keys them by gameKey
// across every game in a week and never clears them on rollover — so this
// needs only the ESPN scoreboard + the resolved highlights file, no matchup.

const hl = { season: null, currentWeek: null, week: null, games: [], videos: {}, checkedAt: null };

async function enterHighlights(targetWeek) {
  $('#view-setup').hidden = true;
  $('#view-mode').hidden = true;
  $('#view-main').hidden = true;
  $('#view-highlights').hidden = false;
  showLoading(true);
  $('#hl-error').hidden = true;
  try {
    // Anchor to a season + newest browsable week; week navigation reuses it.
    const base = browseSeasonWeek(await api.getNflState());
    hl.season = base.season;
    hl.currentWeek = base.week;
    // Default to the most recent week that actually has finished games, so the
    // "latest game week" never opens empty mid-week before kickoff.
    let week = targetWeek;
    if (week == null) {
      const games = await api.getScoreboard(hl.season, hl.currentWeek);
      week = chooseDefaultWeek(hl.currentWeek, games);
    }
    await loadHighlightsWeek(week);
  } catch (err) {
    $('#hl-list').replaceChildren();
    $('#hl-checked').textContent = '';
    $('#hl-error').textContent = `Couldn’t load highlights: ${err.message}`;
    $('#hl-error').hidden = false;
  } finally {
    showLoading(false);
  }
}

async function loadHighlightsWeek(week) {
  showLoading(true);
  try {
    const [games, remote] = await Promise.all([
      api.getScoreboard(hl.season, week),
      api.getRemoteHighlights(hl.season, week),
    ]);
    hl.week = week;
    hl.games = [...games].sort((a, b) => new Date(a.date) - new Date(b.date));
    hl.videos = remote?.videos || {};
    hl.checkedAt = remote?.checkedAt || null;
    renderHighlights();
    autoCheckIfStale();
  } finally {
    showLoading(false);
  }
}

function renderHighlights() {
  const sel = $('#hl-week-select');
  const opts = weekOptions(hl.currentWeek);
  if (sel.options.length !== opts.length) {
    sel.replaceChildren();
    for (const w of opts) sel.append(new Option(`Week ${w}`, w));
  }
  sel.value = String(hl.week);

  renderChecked($('#hl-checked'), hl.checkedAt);
  renderCheckButtons();

  const list = $('#hl-list');
  list.replaceChildren();
  if (!hl.games.length) {
    list.append(el('div', 'empty-state', 'No games scheduled for this week yet.'));
    return;
  }
  for (const g of hl.games) {
    const card = gameCardBase(g);
    card.append(highlightEl(g, hl.videos[g.gameKey], hl));
    list.append(card);
  }
}

function renderNews(ctx) {
  if (config.mode !== 'delay') return;
  $('#news-hint').textContent =
    `Latest scoring, delayed ${config.delayMinutes} min to match your view — never ahead of it.`;
  const feed = $('#news-feed');
  feed.replaceChildren();

  // Only snapshots old enough for the delay are ever seen (spoiler rule 1);
  // the gating decision lives in gate.js, we just format the result here.
  const snaps = visibleSnapshots(ctx);
  // The feed follows the matchup on screen, so flicking to another one shows
  // that matchup's scoring rather than silently staying on yours.
  const view = currentMatchup();
  const starters = [...(view?.a?.starters || []), ...(view?.b?.starters || [])];
  const events = buildFeed(snaps, data.playerMeta, starters);

  if (!events.length) {
    feed.append(el('div', 'news-empty',
      'No plays yet in your delayed window. Scoring will appear here as it clears the delay.'));
    return;
  }

  const mine = new Set(view?.a?.starters || []);
  for (const ev of events.slice(0, 60)) {
    const item = el('div', 'news-item');
    const delta = el('div', `delta${ev.pointsDelta < 0 ? ' neg' : ''}`,
      `${ev.pointsDelta > 0 ? '+' : ''}${ev.pointsDelta.toFixed(1)}`);
    const body = el('div', 'body');
    const who = mine.has(ev.pid) ? `${ev.name}` : `${ev.name} (opp)`;
    body.append(el('div', 'who', who));
    if (ev.description) body.append(el('div', 'what', ev.description));
    const when = el('div', 'when',
      new Date(ev.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    item.append(delta, body, when);
    feed.append(item);
  }
}

/* ---------------- manual highlight check ---------------- */
// The hourly resolver is the normal path; this is the "I don't want to wait an
// hour" button. It asks /api/refresh to dispatch the workflow, then polls the
// week's highlight file until its `checkedAt` moves — the workflow takes ~20s,
// so there is nothing to render synchronously.

const CHECK_POLL_MS = 4000;
const CHECK_TIMEOUT_MS = 90_000;
const CHECK_BUTTONS = ['#btn-check-highlights', '#btn-hl-check'];

let checkInFlight = false;
let checkUnavailable = false; // server said the token isn't configured

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function renderCheckButtons() {
  const q = quotaState(store.loadRefreshQuota(), WEEKLY_REFRESH_LIMIT);
  for (const sel of CHECK_BUTTONS) {
    const btn = $(sel);
    if (!btn) continue;
    btn.hidden = checkUnavailable;
    btn.disabled = checkInFlight || q.exhausted;
    btn.textContent = checkInFlight ? 'Checking…' : 'Check now';
    btn.title = q.exhausted
      ? `Weekly limit of ${q.limit} checks reached — resets ${resetsAt().toLocaleDateString([], { weekday: 'long' })}.`
      : `${q.remaining} of ${q.limit} checks left this week`;
  }
}

// Only shown once you've actually spent something, so the common case stays
// uncluttered — but the number is always one tap away in the button's tooltip.
function quotaSuffix() {
  const q = quotaState(store.loadRefreshQuota(), WEEKLY_REFRESH_LIMIT);
  if (checkUnavailable || q.used === 0) return '';
  if (q.exhausted) {
    return ` · no checks left until ${resetsAt().toLocaleDateString([], { weekday: 'long' })}`;
  }
  return ` · ${q.remaining} checks left this week`;
}

async function checkHighlightsNow({ silent = false } = {}) {
  if (checkInFlight) return;
  // A background check never interrupts with a toast; it either quietly
  // produces a highlight or quietly doesn't.
  const say = (msg) => { if (!silent) flashSaved(msg); };
  const spend = spendRefresh(store.loadRefreshQuota(), WEEKLY_REFRESH_LIMIT);
  if (!spend.ok) {
    say(`Weekly limit of ${spend.state.limit} checks reached`);
    renderCheckButtons();
    return;
  }

  const onHighlightsView = !$('#view-highlights').hidden;
  const season = onHighlightsView ? hl.season : config.season;
  const week = onHighlightsView ? hl.week : config.week;
  const before = (onHighlightsView ? hl.checkedAt : data?.highlightsCheckedAt) || 0;

  checkInFlight = true;
  renderCheckButtons();
  try {
    await api.requestHighlightCheck();
    // Charged only once the server accepts it, so a refusal is free.
    store.saveRefreshQuota(spend.stored);
    renderCheckButtons();

    const fresh = await pollForCheck(season, week, before);
    if (!fresh) {
      // Most likely the `snapshots` concurrency group is held by the Sunday
      // live recorder; the dispatch is queued, not lost.
      say('Check queued — results will appear shortly');
      return;
    }
    applyHighlights(fresh, onHighlightsView);
    const added = Object.keys(fresh.videos || {}).length;
    // A background check that actually turned something up is worth saying.
    if (!silent || added) {
      flashSaved(added
        ? `Checked — ${added} highlight${added === 1 ? '' : 's'} available`
        : 'Checked — none up yet');
    }
  } catch (err) {
    if (err.code === 'not-configured') {
      checkUnavailable = true;
      say('Manual checks aren’t set up on the server');
    } else if (err.code === 'rate-limited') {
      say('Weekly check limit reached');
    } else {
      say('Could not start a check');
    }
  } finally {
    checkInFlight = false;
    renderCheckButtons();
    if (onHighlightsView) renderHighlights(); else if (data) render();
  }
}

/* ---------------- automatic staleness check ---------------- */
// GitHub does not deliver scheduled workflows reliably on a quiet repo: the
// hourly resolver cron landed 5 times in 24 hours, at gaps of 2.5-4.6 hours
// (CLAUDE.md fact 8 — it turns out to apply to hourly crons, not just */5).
// A Thursday-night game that ends inside one of those gaps still reads
// "No highlight yet" the next morning, which is the bug this closes.
//
// So the app stops relying on the cron alone. Opening it is itself a reliable
// trigger, and now dispatches a check when — and only when — one would
// actually help: all four conditions must hold, so a routine open costs
// nothing and a stale morning open costs one check.
const AUTO_CHECK_STALE_MS = 15 * 60_000;
let lastAutoCheckAt = 0;

// A stored link that fails validation counts as missing, not as resolved —
// otherwise a wrong-year link would suppress the very check that replaces it.
function finishedWithoutHighlight(games, videos, ctx) {
  return (games || []).some((g) => g.state === 'post'
    && !isHighlightForGame(videos?.[g.gameKey], { ...g, season: ctx?.season, week: ctx?.week }));
}

async function autoCheckIfStale() {
  if (checkInFlight || checkUnavailable) return;
  if (Date.now() - lastAutoCheckAt < AUTO_CHECK_STALE_MS) return;
  if (quotaState(store.loadRefreshQuota(), WEEKLY_REFRESH_LIMIT).exhausted) return;

  const onHighlightsView = !$('#view-highlights').hidden;
  const games = onHighlightsView ? hl.games : data?.games;
  const videos = onHighlightsView ? hl.videos : data?.highlights;
  const checkedAt = (onHighlightsView ? hl.checkedAt : data?.highlightsCheckedAt) || 0;

  // Nothing to find, or the server looked recently enough that a fresh run
  // would just hit the resolver's per-game backoff and do nothing anyway.
  if (!finishedWithoutHighlight(games, videos, onHighlightsView ? hl : config)) return;
  if (Date.now() - checkedAt < AUTO_CHECK_STALE_MS) return;

  lastAutoCheckAt = Date.now();
  await checkHighlightsNow({ silent: true });
}

async function pollForCheck(season, week, before) {
  const deadline = Date.now() + CHECK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(CHECK_POLL_MS);
    const body = await api.getRemoteHighlights(season, week, { fresh: true });
    if (body && (body.checkedAt || 0) > before) return body;
  }
  return null;
}

function applyHighlights(body, onHighlightsView) {
  if (onHighlightsView) {
    hl.videos = body.videos || {};
    hl.checkedAt = body.checkedAt || null;
  } else if (data) {
    data.highlights = body.videos || {};
    data.highlightsCheckedAt = body.checkedAt || null;
  }
}

/* ---------------- update check ---------------- */
// Detect when a newer build has been deployed and offer a one-tap refresh, so
// nobody has to clear their cache to update. /api/version returns the live
// deployment id; if it changes from what we booted with, a new version is out.
// (Combined with no-cache headers on the HTML/JS/CSS, the reload then actually
// picks up the new code.)

let bootVersion = null;

async function fetchVersion() {
  try {
    const res = await fetch('/api/version', { cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()).version || null;
  } catch { return null; }
}

async function checkForUpdate() {
  const v = await fetchVersion();
  if (!v) return; // no version endpoint (local dev / other host) — button still refreshes manually
  if (bootVersion === null) { bootVersion = v; return; }
  if (v !== bootVersion) $('#btn-refresh').classList.add('update');
}

function startUpdateChecks() {
  checkForUpdate();
  setInterval(checkForUpdate, 5 * 60_000);
  // Hide "Check now" up front where the server can't dispatch one, rather than
  // letting the first tap be the thing that discovers it.
  api.getCheckCapability().then((cap) => {
    checkUnavailable = !cap?.configured;
    renderCheckButtons();
  });
}

// Coming back to the app (tab refocused, home-screen app resumed) is the
// moment the on-screen data is most likely to be stale — the 60s recorder
// tick is throttled or suspended while backgrounded, so nothing has been
// pulled in the meantime. Re-check both the deployed build and the week's data.
async function refreshOnResume() {
  if (document.hidden) return;
  checkForUpdate();
  if (!$('#view-highlights').hidden) {
    // Backgrounded across a week or season change: re-anchor, don't just reload.
    const nfl = await api.getNflState().catch(() => null);
    const base = nfl && browseSeasonWeek(nfl);
    if (base && hl.week != null && (base.season !== hl.season || base.week !== hl.currentWeek)) {
      await enterHighlights();
      return;
    }
    if (hl.week != null) await loadHighlightsWeek(hl.week).catch(() => { /* transient */ });
    autoCheckIfStale();
    return;
  }
  if (data && !$('#view-main').hidden) {
    // A home-screen app can sit in the background for weeks without reloading.
    if (await followCurrentWeek()) { await loadWeek(); return; }
    await refreshServerData();
    render();
    autoCheckIfStale();
  }
}

/* ---------------- drawer ---------------- */

function openDrawer() { $('#drawer').hidden = false; }
function closeDrawer() { $('#drawer').hidden = true; }
function openLeagueSheet() { $('#league-sheet').hidden = false; }
function closeLeagueSheet() { $('#league-sheet').hidden = true; }
function openHlDrawer() { $('#hl-drawer').hidden = false; }
function closeHlDrawer() { $('#hl-drawer').hidden = true; }

/* ---------------- routing ---------------- */
// The Highlights view has its own shareable URL (/highlights, a Vercel rewrite
// to index.html). The two views reach each other only through the menu.

function goHighlights() {
  if (location.pathname !== '/highlights') history.pushState({ view: 'highlights' }, '', '/highlights');
  enterHighlights();
}

function goApp() {
  if (location.pathname !== '/') history.pushState({ view: 'app' }, '', '/');
  $('#view-highlights').hidden = true;
  if (data) render(); else bootApp();
}

function route() {
  if (location.pathname === '/highlights') enterHighlights();
  else bootApp();
}

/* ---------------- events ---------------- */

$('#btn-connect').onclick = () => connect();
$('#username').addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); });
$('#btn-menu').onclick = openDrawer;
for (const sel of CHECK_BUTTONS) $(sel).onclick = checkHighlightsNow;
$('#btn-refresh').onclick = () => location.reload();
document.querySelectorAll('#drawer [data-close]').forEach((elm) => { elm.onclick = closeDrawer; });
$('#btn-settings').onclick = () => { closeDrawer(); showSetup(); };
$('#btn-to-highlights').onclick = () => { closeDrawer(); goHighlights(); };

// Highlights view: menu is the way back to the league app.
$('#btn-hl-menu').onclick = openHlDrawer;
$('#btn-hl-refresh').onclick = () => location.reload();
document.querySelectorAll('#hl-drawer [data-hl-close]').forEach((elm) => { elm.onclick = closeHlDrawer; });
$('#btn-hl-to-app').onclick = () => { closeHlDrawer(); goApp(); };
$('#hl-week-select').onchange = (e) => { closeHlDrawer(); loadHighlightsWeek(Number(e.target.value)); };
$('#btn-set-default').onclick = () => {
  config.defaultLeagueId = config.leagueId;
  config.defaultSeason = config.season;
  config.defaultMode = config.mode;
  config.defaultDelayMinutes = config.delayMinutes;
  store.saveConfig(config);
  flashSaved('Default set');
  renderDefaultHint();
};
// The header's league name is the fast path to another league.
$('#btn-league').onclick = () => { if (leagueOptions().length > 1) openLeagueSheet(); };
document.querySelectorAll('#league-sheet [data-league-close]').forEach((elm) => {
  elm.onclick = closeLeagueSheet;
});

$('#btn-custom-opponent').onclick = openOpponentSheet;
document.querySelectorAll('#opponent-sheet [data-opponent-close]').forEach((elm) => {
  elm.onclick = closeOpponentSheet;
});
$('#btn-matchup-prev').onclick = () => stepMatchup(-1);
$('#btn-matchup-next').onclick = () => stepMatchup(1);
$('#matchup-label').onclick = goToMyMatchup;
$('#week-select').onchange = (e) => goToWeek(Number(e.target.value));
$('#delay-select').onchange = (e) => { config.delayMinutes = Number(e.target.value); store.saveConfig(config); render(); };
document.querySelectorAll('.mode-switch button').forEach((b) => {
  b.onclick = () => { config.mode = b.dataset.mode; store.saveConfig(config); render(); };
});
document.querySelectorAll('.bottom-nav button').forEach((b) => {
  b.onclick = () => { activeTab = b.dataset.tab; render(); };
});
document.querySelectorAll('#mode-choices button').forEach((b) => {
  b.onclick = () => { config.mode = b.dataset.mode; updateModeChoiceUI(); };
});
$('#mode-delay-select').onchange = (e) => { config.delayMinutes = Number(e.target.value); };
$('#btn-mode-confirm').onclick = () => {
  config.modeConfirmed = true;
  store.saveConfig(config);
  enterMain();
};

async function enterMain() {
  $('#view-setup').hidden = true;
  if (!config.modeConfirmed) { showModeChoice(); return; }
  showLoading(true);
  await followCurrentWeek();
  loadWeek();
}

// Normal (non-highlights) launch. A saved global default opens straight into
// that league + season + mode; otherwise resume the last league or show setup.
function bootApp() {
  $('#view-highlights').hidden = true;
  if (config.userId && config.defaultLeagueId && config.defaultSeason) {
    config.leagueId = config.defaultLeagueId;
    // A default is a league + mode, never a week: a saved week only means
    // anything within its own season, and followCurrentWeek keeps it current.
    if (config.season !== config.defaultSeason) config.week = null;
    config.season = config.defaultSeason;
    config.mode = config.defaultMode || config.mode;
    if (config.defaultDelayMinutes) config.delayMinutes = config.defaultDelayMinutes;
    config.modeConfirmed = true;
    enterMain();
  } else if (config.userId && config.leagueId && config.season && config.week) {
    enterMain();
  } else {
    showSetup();
    connect(config.username);
  }
}

window.addEventListener('popstate', route);
document.addEventListener('visibilitychange', refreshOnResume);
route();

startUpdateChecks();
