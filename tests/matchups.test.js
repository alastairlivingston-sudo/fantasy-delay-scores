import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyCustomOpponent, buildMatchups, canPickOpponent, leagueStarters, opponentChoices,
} from '../js/matchups.js';
import { customOpponentFor, setCustomOpponent } from '../js/state.js';

const side = (roster_id, matchup_id, starters = []) => ({ roster_id, matchup_id, starters });
const name = (s) => (s ? `Team ${s.roster_id}` : undefined);

test('rosters are paired by matchup_id', () => {
  const rows = [side(1, 1), side(2, 1), side(3, 2), side(4, 2)];
  const pairs = buildMatchups(rows, rows[0], name);
  assert.equal(pairs.length, 2);
  assert.deepEqual(pairs.map((m) => [m.aName, m.bName]),
    [['Team 1', 'Team 2'], ['Team 3', 'Team 4']]);
});

test('your matchup comes first, whatever its matchup_id', () => {
  const rows = [side(1, 1), side(2, 1), side(9, 5), side(8, 5)];
  const pairs = buildMatchups(rows, rows[2], name); // roster 9, in the LAST matchup
  assert.equal(pairs[0].mine, true);
  assert.equal(pairs[0].aName, 'Team 9');
  assert.equal(pairs.filter((m) => m.mine).length, 1);
});

test('the others keep matchup_id order behind yours', () => {
  const rows = [side(5, 3), side(6, 3), side(1, 1), side(2, 1), side(3, 2), side(4, 2)];
  const pairs = buildMatchups(rows, rows[4], name); // roster 3, matchup 2
  assert.deepEqual(pairs.map((m) => m.id), [2, 1, 3]);
});

test('you always read on the left', () => {
  const rows = [side(7, 4), side(2, 4)];
  const pairs = buildMatchups(rows, rows[1], name); // Sleeper listed you second
  assert.equal(pairs[0].aName, 'Team 2');
  assert.equal(pairs[0].bName, 'Team 7');
});

test('a bye keeps its entry with one side', () => {
  const rows = [side(1, 1), side(2, 1), side(3, 2)];
  const pairs = buildMatchups(rows, rows[0], name);
  const bye = pairs.find((m) => m.id === 2);
  assert.equal(bye.aName, 'Team 3');
  assert.equal(bye.b, undefined);
  assert.equal(bye.bName, undefined);
});

test('rows with no matchup_id (pre-season) each stand alone, after the paired ones', () => {
  const rows = [side(1, null), side(2, null), side(3, 1), side(4, 1)];
  const pairs = buildMatchups(rows, rows[0], name);
  assert.equal(pairs[0].mine, true, 'yours still leads');
  assert.equal(pairs[0].b, undefined);
  assert.equal(pairs.length, 3);
  assert.deepEqual(pairs.slice(1).map((m) => m.id), [1, null]);
});

test('no roster of your own still lists the league', () => {
  const rows = [side(1, 1), side(2, 1)];
  const pairs = buildMatchups(rows, undefined, name);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].mine, false);
});

test('empty input is an empty list, not a throw', () => {
  assert.deepEqual(buildMatchups([], undefined), []);
  assert.deepEqual(buildMatchups(undefined, undefined), []);
});

test('leagueStarters collects every roster, de-duplicated', () => {
  const rows = [side(1, 1, ['a', 'b']), side(2, 1, ['c']), side(3, 2, ['d', 'a'])];
  const pairs = buildMatchups(rows, rows[0], name);
  assert.deepEqual(leagueStarters(pairs).sort(), ['a', 'b', 'c', 'd']);
});

test('leagueStarters tolerates a missing side and no input', () => {
  assert.deepEqual(leagueStarters([{ a: { starters: ['x'] }, b: undefined }]), ['x']);
  assert.deepEqual(leagueStarters(undefined), []);
});

const unpairedWeek = () => {
  const rows = [side(1, null), side(2, null), side(3, 1), side(4, 1)];
  return buildMatchups(rows, rows[0], name);
};

test('an opponent can be picked only in weeks 16-17 and only without a Sleeper matchup', () => {
  const pairs = unpairedWeek();
  assert.deepEqual([15, 16, 17, 18].map((w) => canPickOpponent(pairs, w)),
    [false, true, true, false]);
  const rows = [side(1, 1), side(2, 1)];
  assert.equal(canPickOpponent(buildMatchups(rows, rows[0], name), 16), false);
  assert.equal(canPickOpponent([], 16), false);
  assert.equal(canPickOpponent(buildMatchups(rows, undefined, name), 16), false);
});

test('choices are every team but yours', () => {
  assert.deepEqual(opponentChoices(unpairedWeek()).map((c) => c.rosterId), [2, 3, 4]);
});

test('a locked opponent fills your matchup and loses their solo entry', () => {
  const pairs = applyCustomOpponent(unpairedWeek(), 16, 2);
  assert.equal(pairs.length, 2);
  assert.equal(pairs[0].custom, true);
  assert.deepEqual([pairs[0].aName, pairs[0].bName], ['Team 1', 'Team 2']);
});

test('an opponent with their own Sleeper matchup keeps it', () => {
  const pairs = applyCustomOpponent(unpairedWeek(), 16, 4);
  assert.equal(pairs[0].b.roster_id, 4);
  assert.ok(pairs.some((m) => m.id === 1 && m.a && m.b));
});

test('a lock never overrides a real matchup, and an unknown team is ignored', () => {
  const rows = [side(1, 1), side(2, 1), side(3, 2), side(4, 2)];
  const real = buildMatchups(rows, rows[0], name);
  assert.equal(applyCustomOpponent(real, 16, 3), real);
  const solo = unpairedWeek();
  assert.equal(applyCustomOpponent(solo, 16, 99), solo);
  assert.equal(applyCustomOpponent(solo, 16, null), solo);
});

test('week 17 inherits the week 16 lock until it has its own, including "nobody"', () => {
  const config = {}; // a config stored before this feature has no customOpponents
  assert.equal(customOpponentFor(config, 'L', 16), null);
  setCustomOpponent(config, 'L', 16, 2);
  assert.equal(customOpponentFor(config, 'L', 17), 2);
  assert.equal(customOpponentFor(config, 'other', 16), null);
  setCustomOpponent(config, 'L', 17, null);
  assert.equal(customOpponentFor(config, 'L', 17), null);
  assert.equal(customOpponentFor(config, 'L', 16), 2);
});
