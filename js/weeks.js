// Pure week-selection helpers for the league app and the standalone highlights
// view. Environment-free (no window/document/fetch) so `node --test`
// covers them, per the project's hard rules.

// The newest regular-season week. Once the NFL playoffs start Sleeper restarts
// its count at 1, so reading `nfl.week` then means week 1 of September: week
// 18's highlights would never be looked for, having mostly landed after the flip.
export function regularWeek(nfl) {
  return nfl.season_type === 'post' ? 18 : clampWeek(nfl.week);
}

// Season + newest browsable week from Sleeper's nfl_state, with no league to
// anchor to. In-season: the live season and its current week. Off/pre-season:
// browse the previous season's final regular-season week, so highlights stay
// testable year-round (owner context: off-season default is last season).
export function browseSeasonWeek(nfl) {
  const inSeason = nfl.season_type === 'regular' || nfl.season_type === 'post';
  if (inSeason) {
    return { season: Number(nfl.season), week: regularWeek(nfl) };
  }
  return { season: Number(nfl.previous_season), week: 18 };
}

// The week a league of the given season opens on. Fantasy ends in week 17, so
// that's where a finished season is browsed — including the current one once the
// NFL playoffs start (Sleeper restarts its week count at 1 for those).
export function weekForSeason(nfl, leagueSeason) {
  if (leagueSeason === Number(nfl.season)) {
    if (nfl.season_type === 'regular') return clampWeek(nfl.week);
    return nfl.season_type === 'post' ? 17 : 1;
  }
  return leagueSeason === Number(nfl.previous_season) ? 17 : 1;
}

// Sleeper issues a league a new id every season, so a saved league (or default)
// would otherwise keep opening last year's forever. Returns the same league in
// the new season: the one that names it as its predecessor, else the only one
// with the same name, else null (not renewed; stay put rather than guess).
export function successorLeague(leagues, old) {
  const newer = (leagues || []).filter((l) => l.season > old.season);
  const renewed = newer.find((l) => l.previousId && l.previousId === old.id);
  if (renewed) return renewed;
  const named = newer.filter((l) => old.name && l.name === old.name);
  return named.length === 1 ? named[0] : null;
}

// Move a saved week on when the NFL has moved on. `weekAsOf` records which NFL
// week the saved choice was made in: while it matches, whatever week you chose
// sticks (reloads included); once it doesn't — or was never recorded — the
// choice is out of date and the current week wins.
export function followWeek({ season, week, weekAsOf }, nfl) {
  const asOf = `${nfl.season}:${nfl.season_type}:${nfl.week}`;
  return {
    week: week && weekAsOf === asOf ? week : weekForSeason(nfl, season),
    weekAsOf: asOf,
  };
}

// Default week to show: the current week if any of its games have finished,
// otherwise the previous week. Mid-week (before Thursday kickoff) the current
// week has no finished games yet, so falling back keeps the view from opening
// empty on the "latest game week".
export function chooseDefaultWeek(week, games) {
  const w = clampWeek(week);
  const anyFinished = (games || []).some((g) => g.state === 'post');
  return anyFinished || w <= 1 ? w : w - 1;
}

// Weeks offered in the navigation dropdown: 1..currentWeek (you can browse any
// week up to and including the latest one, since highlight files are never
// cleared on rollover).
export function weekOptions(currentWeek) {
  const n = clampWeek(currentWeek);
  return Array.from({ length: n }, (_, i) => i + 1);
}

function clampWeek(week) {
  return Math.min(Math.max(Number(week) || 1, 1), 18);
}
