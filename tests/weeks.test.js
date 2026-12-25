import test from 'node:test';
import assert from 'node:assert/strict';
import {
  browseSeasonWeek, chooseDefaultWeek, followWeek, regularWeek, successorLeague, weekForSeason, weekOptions,
} from '../js/weeks.js';

test('browseSeasonWeek uses the live season + week when in season', () => {
  assert.deepEqual(
    browseSeasonWeek({ season: '2025', week: 7, season_type: 'regular', previous_season: '2024' }),
    { season: 2025, week: 7 });
  assert.deepEqual(
    browseSeasonWeek({ season: '2025', week: 19, season_type: 'post', previous_season: '2024' }),
    { season: 2025, week: 18 }, 'clamps to the last regular-season week');
});

test('browseSeasonWeek browses the previous season off-season', () => {
  assert.deepEqual(
    browseSeasonWeek({ season: '2026', week: 1, season_type: 'off', previous_season: '2025' }),
    { season: 2025, week: 18 });
  assert.deepEqual(
    browseSeasonWeek({ season: '2026', week: 1, season_type: 'pre', previous_season: '2025' }),
    { season: 2025, week: 18 });
});

test('chooseDefaultWeek keeps the current week once a game has finished', () => {
  assert.equal(chooseDefaultWeek(7, [{ state: 'pre' }, { state: 'post' }]), 7);
  assert.equal(chooseDefaultWeek(7, [{ state: 'in' }, { state: 'post' }]), 7);
});

test('chooseDefaultWeek falls back a week when nothing has finished yet', () => {
  assert.equal(chooseDefaultWeek(7, [{ state: 'pre' }, { state: 'pre' }]), 6);
  assert.equal(chooseDefaultWeek(7, []), 6);
});

test('chooseDefaultWeek never falls below week 1', () => {
  assert.equal(chooseDefaultWeek(1, [{ state: 'pre' }]), 1);
});

test('weekOptions lists 1..currentWeek, clamped to the season', () => {
  assert.deepEqual(weekOptions(3), [1, 2, 3]);
  assert.deepEqual(weekOptions(1), [1]);
  assert.deepEqual(weekOptions(25), Array.from({ length: 18 }, (_, i) => i + 1));
  assert.deepEqual(weekOptions(0), [1]);
});

const nfl = (week, season_type = 'regular') =>
  ({ season: '2026', previous_season: '2025', season_type, week });

test('weekForSeason: live week, then week 17 once the season is over', () => {
  assert.equal(weekForSeason(nfl(16), 2026), 16);
  assert.equal(weekForSeason(nfl(1, 'post'), 2026), 17, 'NFL playoffs restart the count');
  assert.equal(weekForSeason(nfl(1, 'pre'), 2026), 1);
  assert.equal(weekForSeason(nfl(1, 'off'), 2025), 17);
});

test('followWeek moves a week saved before weekAsOf existed', () => {
  assert.equal(followWeek({ season: 2026, week: 3 }, nfl(16)).week, 16);
});

test('followWeek keeps a chosen week until the NFL week changes', () => {
  const { weekAsOf } = followWeek({ season: 2026, week: null }, nfl(16));
  const chosen = { season: 2026, week: 15, weekAsOf };
  assert.equal(followWeek(chosen, nfl(16)).week, 15);
  assert.equal(followWeek(chosen, nfl(17)).week, 17);
});

test('NFL playoffs: the week restarts at 1 but the regular season ended at 18', () => {
  assert.equal(regularWeek(nfl(1, 'post')), 18);
  assert.equal(regularWeek(nfl(16)), 16);
  assert.deepEqual(browseSeasonWeek(nfl(1, 'post')), { season: 2026, week: 18 });
});

test('successorLeague follows the renewal link, then a unique name, else nothing', () => {
  const old = { id: 'a', season: 2026, name: 'MTS' };
  const renamed = { id: 'b', season: 2027, name: 'New name', previousId: 'a' };
  const sameName = { id: 'c', season: 2027, name: 'MTS', previousId: null };
  const oldSelf = { ...old, previousId: null };
  assert.equal(successorLeague([oldSelf, sameName, renamed], old), renamed);
  assert.equal(successorLeague([oldSelf, sameName], old), sameName);
  assert.equal(successorLeague([sameName, { ...sameName, id: 'd' }], old), null, 'ambiguous');
  assert.equal(successorLeague([oldSelf], old), null);
});
