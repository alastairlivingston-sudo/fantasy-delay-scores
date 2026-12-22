// The league's matchups, as the matchup tab flicks through them.
// Pure: no window/document/fetch, so `node --test` covers it.

/**
 * Sleeper returns one row per roster, paired by `matchup_id`. Group those rows
 * into matchups, yours first — index 0 is always "your matchup", so a league or
 * week change can just reset to 0.
 *
 * A side can be missing: an odd-sized league gives someone a bye, and a league
 * that hasn't started has rows with no matchup_id at all. Those stay in the
 * list as one-sided entries rather than disappearing — the roster view already
 * tolerates a short side.
 *
 * sides:  [{roster_id, matchup_id, starters, players_points}]
 * mySide: the row for your roster (identity, not a copy), or undefined
 * nameOf: (side) => display name
 * Returns [{id, a, b, aName, bName, mine}]
 */
export function buildMatchups(sides, mySide, nameOf = () => undefined) {
  const paired = new Map();
  const unpaired = [];
  for (const side of sides || []) {
    if (side.matchup_id == null) { unpaired.push([side]); continue; }
    paired.set(side.matchup_id, [...(paired.get(side.matchup_id) || []), side]);
  }

  const groups = [...paired.entries()]
    .sort((x, y) => Number(x[0]) - Number(y[0]))
    .map(([id, group]) => ({ id, group }))
    .concat(unpaired.map((group) => ({ id: null, group })));

  return groups
    .map(({ id, group }) => {
      // Your roster always reads on the left, whichever side Sleeper listed it.
      const ordered = mySide && group[1] === mySide ? [group[1], group[0]] : group;
      const [a, b] = ordered;
      return {
        id, a, b,
        aName: nameOf(a), bName: nameOf(b),
        mine: Boolean(mySide) && ordered.includes(mySide),
      };
    })
    // Array.prototype.sort is stable, so the rest keep matchup_id order.
    .sort((x, y) => Number(y.mine) - Number(x.mine));
}

// Weeks where a league can still be playing legs Sleeper has no matchup for:
// it stops pairing teams once its own bracket is done with them, but a
// best-of-three in the loser bracket runs on.
export const CUSTOM_OPPONENT_WEEKS = [16, 17];

/** May you pick an opponent? Only when Sleeper itself shows you without one. */
export function canPickOpponent(pairs, week) {
  const mine = (pairs || []).find((m) => m.mine);
  return CUSTOM_OPPONENT_WEEKS.includes(Number(week)) && Boolean(mine?.a) && !mine.b;
}

/** Every other roster in the league: [{rosterId, name}], by name. */
export function opponentChoices(pairs) {
  const out = [];
  for (const m of pairs || []) {
    if (!m.mine && m.a) out.push({ rosterId: m.a.roster_id, name: m.aName });
    if (!m.mine && m.b) out.push({ rosterId: m.b.roster_id, name: m.bName });
  }
  return out.sort((x, y) => String(x.name).localeCompare(String(y.name)));
}

/**
 * Put the locked opponent opposite you. Takes buildMatchups output and returns
 * a new list; a no-op whenever Sleeper has a real matchup for you, so the lock
 * can never override one. The opponent's own one-sided entry is dropped (they
 * are in yours now), but a real Sleeper matchup of theirs stays.
 */
export function applyCustomOpponent(pairs, week, rosterId) {
  if (rosterId == null || !canPickOpponent(pairs, week)) return pairs;
  const choice = opponentChoices(pairs).find((c) => c.rosterId === rosterId);
  if (!choice) return pairs; // no longer in the league
  const theirs = pairs.find((m) =>
    !m.mine && (m.a?.roster_id === rosterId || m.b?.roster_id === rosterId));
  const b = theirs.a?.roster_id === rosterId ? theirs.a : theirs.b;
  return pairs
    .filter((m) => m !== theirs || (m.a && m.b))
    .map((m) => (m.mine ? { ...m, b, bName: choice.name, custom: true } : m));
}

/** Every starter on every roster in the league, de-duplicated. */
export function leagueStarters(pairs) {
  const ids = new Set();
  for (const m of pairs || []) {
    for (const side of [m.a, m.b]) {
      for (const pid of side?.starters || []) ids.add(pid);
    }
  }
  return [...ids];
}
