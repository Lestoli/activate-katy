// Checks Activate Katy scores and logs every new personal best.
// usage: node katy-check.mjs <data-dir>
import fs from 'node:fs';
import path from 'node:path';

export const LOC = 17;
const API = process.env.KATY_API || 'https://playactivate.com/api';
const UA = 'Mozilla/5.0 (compatible; KatyScoreTracker; +https://lestoli.github.io/activate-katy/)';
const TOP = 100;        // size of the board
const KEEP = 150;       // players kept in the file, so nobody flickers in and out at #100
const SWEEP = 10;       // longest-unchecked players read every run, so everyone gets a full read about once an hour
const ACTIVE = 3 * 3600e3; // keep a close eye on players for this long after their last new score or badge
const FRESH = 120e3;        // a copy made in the last two minutes counts as current
const MAX_EVENTS = 5000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function once(p) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(API + p, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(30000) });
      if (r.status === 404) return { body: null, made: Date.now() };
      if (!r.ok) throw new Error(p + ' -> ' + r.status);
      return { body: await r.json(), made: Date.parse(r.headers.get('last-modified')) || Date.now() };
    } catch (e) { if (i >= 2) throw e; await sleep(2000 * (i + 1)); }
  }
}

// Activate's servers each hand out their last saved copy, which can be hours old, and only then make a new one.
// So look at when the copy was made, and ask again shortly after if it is old. Keeps the newest copy seen.
export const stats = { old: 0, stuck: 0, oldest: 0 };
export async function get(p) {
  if (/\/(games|rooms)$/.test(p)) return (await once(p)).body; // these almost never change
  let best;
  for (let i = 0; i < 5; i++) {
    const r = await once(`${p}?t=${Date.now()}`);
    if (!best || r.made > best.made) best = r;
    const age = Date.now() - best.made;
    if (age < FRESH) return best.body;
    if (!i) { stats.old++; stats.oldest = Math.max(stats.oldest, age); }
    await sleep(1200);
  }
  stats.stuck++;
  return best.body;
}

const enc = encodeURIComponent;
export const key = n => n.toLowerCase();

// [{gameId, levelId, highScore}] -> { gameId: [score per level, 0 = not cleared] }
export function pack(scores) {
  const o = {};
  for (const s of scores || []) {
    const lv = Number(s.levelId), hs = Number(s.highScore);
    if (!(lv >= 0 && lv < 50) || !(hs > 0)) continue;
    const a = (o[s.gameId] ||= []);
    while (a.length <= lv) a.push(0);
    a[lv] = Math.max(a[lv], hs);
  }
  return o;
}

export function diff(prev, next) {
  const out = [];
  for (const g in next) next[g].forEach((v, l) => {
    const was = prev[g]?.[l] || 0;
    if (v > was) out.push({ g: +g, l, v, p: was });
  });
  return out;
}

export async function run({ data, events, extra = [], now = Date.now(), fetcher = get, pause = 350, log = console.log }) {
  const first = !data;
  data ||= { players: {} };
  const [year, all, games, rooms] = [
    await fetcher(`/location/${LOC}/yearly-leaders`), await fetcher(`/location/${LOC}/leaderboard`),
    await fetcher(`/location/${LOC}/games`), await fetcher(`/location/${LOC}/rooms`)];
  if (!Array.isArray(year) || !Array.isArray(all) || !Array.isArray(games) || !games.length || !Array.isArray(rooms))
    throw new Error('Activate returned something unexpected; leaving the saved data alone');

  data.games = games.map(g => ({ id: g.id, n: g.name, r: g.roomId, t: g.type, i: g.roomIndex, c: g.levels.length }));
  data.rooms = rooms.map(r => ({ id: r.id, n: r.name }));

  const P = data.players;
  const ranked = Object.values(P).sort((a, b) => b.total - a.total);
  const cutoff = ranked.length >= TOP ? ranked[TOP - 1].rank : 0;
  const queue = new Map();
  for (const x of all) {
    const k = key(x.playerName);
    if (!P[k] || P[k].total !== x.score) queue.set(k, x.playerName);
  }
  for (const x of year) {
    const k = key(x.playerName);
    // The yearly list restarts every January 1. Known players are refetched when their number moves;
    // new names only join once they are high enough for the all-time top 100.
    if (P[k] ? P[k].yr !== x.score : x.playerRank >= cutoff) queue.set(k, x.playerName);
  }
  for (const n of extra) if (!P[key(n)]) queue.set(key(n), n);
  // Badges can arrive without a new score, so anyone active lately is read on every check.
  Object.entries(P).filter(([, p]) => p.last && now - p.last < ACTIVE).sort((a, b) => b[1].last - a[1].last).slice(0, 15)
    .forEach(([k, p]) => queue.has(k) || queue.set(k, p.n));
  if (!first) Object.entries(P).sort((a, b) => a[1].at - b[1].at).slice(0, SWEEP)
    .forEach(([k, p]) => queue.has(k) || queue.set(k, p.n));

  const oldRec = data.records || {};
  const fresh = [];
  let failed = 0;
  for (const [k, name] of queue) {
    try {
      const d = await fetcher(`/player/${enc(name)}/location/${LOC}`);
      await sleep(pause);
      if (!d || !Array.isArray(d.scores)) continue;
      const old = P[k], s = pack(d.scores);
      const gained = old ? diff(old.s, s) : [];
      // A best never goes down, so an older cached reply can't erase one.
      if (old) for (const g in old.s) old.s[g].forEach((v, l) => {
        s[g] ||= []; while (s[g].length <= l) s[g].push(0); s[g][l] = Math.max(s[g][l], v);
      });
      const p = { n: d.playerName, rank: d.playerRank, total: d.totalScore, stand: d.standing, yr: d.yearlyScore, at: now, s, b: old?.b || [] };
      if (old?.last) p.last = old.last;
      for (const e of gained) fresh.push({ t: now, from: old.at, u: p.n, ...e });
      const b = await fetcher(`/player/${enc(name)}/badges/${LOC}`).catch(() => null);
      await sleep(pause);
      if (Array.isArray(b) && b.length) {
        const got = b.filter(x => x.status).map(x => x.id), had = new Set(p.b);
        // An empty saved list means the badges were never read, so the first read is a starting point, not news.
        if (had.size) for (const id of got) if (!had.has(id)) fresh.push({ t: now, from: old.at, u: p.n, b: id });
        p.b = [...new Set([...p.b, ...got])];
        data.badges = b.map(x => ({ id: x.id, n: x.name, d: x.description }));
      }
      if (fresh.at(-1)?.u === p.n) p.last = now;
      P[k] = p;
    } catch (e) { failed++; log('skipped ' + name + ': ' + e.message); }
  }

  if (first || fresh.some(e => !e.b) || now - (data.recAt || 0) > 3600e3) {
    const rec = {};
    for (const r of rooms) {
      const h = await fetcher(`/location/${LOC}/rooms/${r.id}/highscores`);
      await sleep(pause);
      Object.assign(rec, pack(h));
    }
    data.records = rec; data.recAt = now;
  }
  // Highest known score per level: Katy's own record list, or a tracked player's score if that is newer.
  for (const p of Object.values(P)) for (const g in p.s) p.s[g].forEach((v, l) => {
    const a = (data.records[g] ||= []); while (a.length <= l) a.push(0); a[l] = Math.max(a[l], v);
  });
  for (const e of fresh) if (!e.b && e.v >= data.records[e.g][e.l]) { e.top = 1; e.r = oldRec[e.g]?.[e.l] || 0; }

  const keepers = new Set([...extra.map(key), ...all.map(x => key(x.playerName))]);
  Object.entries(P).sort((a, b) => b[1].total - a[1].total).slice(KEEP).forEach(([k]) => keepers.has(k) || delete P[k]);

  data.loc = 'Katy';
  data.since ||= now;
  events = [...fresh.sort((a, b) => a.u.localeCompare(b.u) || !!a.b - !!b.b || (a.b ? a.b - b.b : a.g - b.g || a.l - b.l)), ...(events || [])].slice(0, MAX_EVENTS);
  log(`${Object.keys(P).length} players, ${queue.size} refreshed, ${fresh.filter(e => !e.b).length} new scores, ${fresh.filter(e => e.b).length} new badges, ${failed} skipped`);
  log(`old copies replaced: ${stats.old - stats.stuck}, still old after 5 tries: ${stats.stuck}, oldest offered: ${Math.round(stats.oldest / 60000)} min`);
  if (queue.size && failed === queue.size) throw new Error('Every player lookup failed');
  return { data, events, fresh };
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const dir = process.argv[2]; if (!dir) throw new Error('data directory missing');
  fs.mkdirSync(dir, { recursive: true });
  // Only a missing file means "first run". A damaged one must stop the check, not wipe the log.
  const read = (f, d) => fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d;
  const F = f => path.join(dir, f);
  const extra = process.argv[3] ? read(process.argv[3], []) : [];
  const now = Date.now();
  const { data, events, fresh } = await run({ data: read(F('data.json'), null), events: read(F('events.json'), []), extra, now });
  const w = (f, o) => { fs.writeFileSync(F(f) + '.tmp', JSON.stringify(o)); fs.renameSync(F(f) + '.tmp', F(f)); };
  w('data.json', data); w('events.json', events); w('status.json', { checked: now, since: data.since });
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `fresh=${fresh.length}\n`);
}
