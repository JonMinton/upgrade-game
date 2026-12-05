// The river as something that can be argued with.
//
// Every water tile has a hidden DEPTH: its distance from the nearest bank,
// capped (bank-side water is 1, mid-channel 2 or 3). A tile of depth d
// swallows d-1 rocks without a trace; the next one breaks the surface and
// the tile becomes ground. Wood behaves like rock in depth-1 water, but in
// anything deeper it floats: one log, one tile of bridge.
//
// Water that is filled has to go somewhere. Each tile turned to ground backs
// the river up: one bank tile just UPSTREAM of the fill floods (the river
// keeps its area, so narrowing it here widens it there). A fill that closes
// the channel completely — a dam — floods a small pool as well. "Upstream"
// is read off a flow field: distance through the water from each body's
// easternmost tile, which is taken to be its mouth.
//
// Between games: sunk and surfaced rocks and the river's new course are
// permanent. Wood is not — each raft and each wooden fill is rolled
// separately when the game completes, and may have washed out by the next.

import { Game, Tl, TILE, WORLD_TW, WORLD_TH, inSafe } from './defs';
import { poisReachable } from './map';
import { rngFor } from './evolve';

const W = WORLD_TW, H = WORLD_TH;

// Mutable at runtime (window.__river) for playtesting.
export const RIVER_CFG = {
  maxDepth: 3,    // deepest a tile can be, however wide the water
  woodKeep: 0.6,  // per tile, per completed game: chance that wood stays put
  backUp: 5,      // how far upstream (in tiles of flow) a fill can flood a bank
  damPool: 2,     // extra bank tiles flooded when a fill dams the channel
};

export interface River {
  depth: Uint8Array;                // per tile; 0 where there is no water
  sunk: Record<number, number>;     // rocks swallowed without surfacing
  land: Record<number, number>;     // water turned to ground: 1 by rock, 2 by wood
  raft: number[];                   // floating logs
  flood: number[];                  // ground turned to water
}

const wet = (t: number): boolean => t === Tl.WATER || t === Tl.ICE || t === Tl.RAFT;

export function waterDepths(tiles: Uint8Array): Uint8Array {
  const d = new Uint8Array(W * H);
  for (let i = 0; i < d.length; i++) if (wet(tiles[i])) d[i] = RIVER_CFG.maxDepth;
  // Erode inward from the banks, one ring per pass.
  for (let k = 1; k < RIVER_CFG.maxDepth; k++) {
    const hit: number[] = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (d[i] < k) continue;
      let shore = false;
      for (let dy = -1; dy <= 1 && !shore; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H || d[ny * W + nx] < k) { shore = true; break; }
      }
      if (shore) hit.push(i);
    }
    for (const i of hit) d[i] = k;
  }
  return d;
}

// Distance through water from each body's mouth (its easternmost tile);
// -1 on dry ground. Bigger is further upstream.
function flowField(tiles: Uint8Array): Int32Array {
  const f = new Int32Array(W * H).fill(-1);
  const q = new Int32Array(W * H);
  const spread = (seed: number, mark: Int32Array, val: (cur: number) => number): number[] => {
    let head = 0, tail = 0;
    q[tail++] = seed; mark[seed] = val(-1);
    while (head < tail) {
      const cur = q[head++], cx = cur % W, cy = (cur / W) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const ni = ny * W + nx;
        if (mark[ni] < 0 && wet(tiles[ni])) { mark[ni] = val(cur); q[tail++] = ni; }
      }
    }
    return Array.from(q.subarray(0, tail));
  };
  const body = new Int32Array(W * H).fill(-1);
  for (let i = 0; i < tiles.length; i++) {
    if (!wet(tiles[i]) || body[i] >= 0) continue;
    const members = spread(i, body, () => 1);
    let mouth = i;
    for (const m of members) if (m % W > mouth % W) mouth = m;
    spread(mouth, f, cur => (cur < 0 ? 0 : f[cur] + 1));
  }
  return f;
}

const say = (g: Game, text: string): void => { g.msg = text; g.msgUntil = g.time + 3.5; };

// A stone or a log goes into the water at (tx, ty). Returns the sound the
// moment deserves: a splash, or the heavier settling of new ground.
export function sinkInto(g: Game, tx: number, ty: number, wood: boolean): 'splash' | 'settle' {
  const rv = g.river, T = g.world.tiles, i = ty * W + tx;
  g.fx.push({ x: tx * TILE + 4, y: ty * TILE + 4, t0: g.time, kind: 0 });
  if (!rv) { T[i] = Tl.PATH; return 'settle'; }
  const d = rv.depth[i] || 1;
  if (wood && d >= 2) {
    T[i] = Tl.RAFT;
    rv.raft.push(i);
    say(g, 'THE LOG FLOATS - IT WILL BEAR YOU');
    return 'splash';
  }
  if (d > 1) {
    rv.depth[i] = d - 1;
    rv.sunk[i] = (rv.sunk[i] ?? 0) + 1;
    say(g, d - 1 > 1 ? 'THE STONE SINKS OUT OF SIGHT' : 'THE STONE SINKS - THE WATER SHALLOWS');
    return 'splash';
  }
  const flow = flowField(T);
  const sound = poisReachable(g.world);
  T[i] = Tl.PATH;
  rv.depth[i] = 0;
  rv.land[i] = wood ? 2 : 1;
  const n = backUp(g, rv, i, flow, sound);
  say(g, (wood ? 'THE LOG WEDGES FAST' : 'THE STONE BREAKS THE SURFACE')
    + (n > 1 ? ' - THE RIVER POOLS BEHIND IT' : n ? ' - THE RIVER SWELLS UPSTREAM' : ''));
  return 'settle';
}

// The displaced water finds a bank. Returns how many tiles flooded.
function backUp(g: Game, rv: River, at: number, flow: Int32Array, wasSound: boolean): number {
  const T = g.world.tiles, ax = at % W, ay = (at / W) | 0, df = flow[at];
  // Dammed? The water just upstream of the fill can no longer reach the
  // water just downstream of it.
  const up: number[] = [], down: number[] = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const nx = ax + dx, ny = ay + dy;
    if ((!dx && !dy) || nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    const ni = ny * W + nx;
    if (T[ni] !== Tl.WATER && T[ni] !== Tl.ICE && T[ni] !== Tl.RAFT) continue;
    (flow[ni] > df ? up : down).push(ni);
  }
  let dam = false;
  if (up.length && down.length) {
    const seen = new Uint8Array(W * H), q = [down[0]];
    seen[down[0]] = 1;
    for (let k = 0; k < q.length; k++) {
      const cx = q[k] % W, cy = (q[k] / W) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const ni = ny * W + nx;
        if (!seen[ni] && wet(T[ni])) { seen[ni] = 1; q.push(ni); }
      }
    }
    dam = up.some(u => !seen[u]);
  }

  // Candidate banks: soft ground beside water that lies a little upstream.
  const cands: { i: number; rank: number }[] = [];
  const R = RIVER_CFG.backUp + 2;
  for (let y = Math.max(1, ay - R); y <= Math.min(H - 2, ay + R); y++) {
    for (let x = Math.max(1, ax - R); x <= Math.min(W - 2, ax + R); x++) {
      const i = y * W + x, t = T[i];
      if (t !== Tl.GRASS && t !== Tl.DIRT && t !== Tl.REED) continue;
      let best = Infinity;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ni = (y + dy) * W + x + dx;
        // Properly upstream: the fill's own cross-section (a step of flow
        // either way) does not count.
        if (T[ni] === Tl.WATER && flow[ni] - df >= 2 && flow[ni] - df <= RIVER_CFG.backUp) best = Math.min(best, flow[ni] - df);
      }
      if (best === Infinity) continue;
      // Never against ground the river has already been made to give up:
      // a causeway must not be chased across the valley by its own flood.
      let made = false;
      for (let dy = -1; dy <= 1 && !made; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (rv.land[(y + dy) * W + x + dx]) { made = true; break; }
      }
      if (made) continue;
      const cx = x * TILE + 4, cy = y * TILE + 4;
      if (inSafe(g.world, cx, cy)) continue;
      if ([g.player, g.rival].some(e => Math.abs(e.x - cx) < 12 && Math.abs(e.y - cy) < 12)) continue;
      if (g.shards.some(s => Math.abs(s.x - cx) < 6 && Math.abs(s.y - cy) < 6)) continue;
      cands.push({ i, rank: best * 100 + Math.abs(x - ax) + Math.abs(y - ay) });
    }
  }
  cands.sort((a, b) => a.rank - b.rank || a.i - b.i);
  let want = 1 + (dam ? RIVER_CFG.damPool : 0), done = 0;
  for (const c of cands) {
    if (done >= want) break;
    const keep = T[c.i];
    T[c.i] = Tl.WATER;
    // The river may move, but it may not strand a shrine, the altar or a home.
    if (wasSound && !poisReachable(g.world)) { T[c.i] = keep; continue; }
    rv.depth[c.i] = 1;
    rv.flood.push(c.i);
    g.fx.push({ x: (c.i % W) * TILE + 4, y: ((c.i / W) | 0) * TILE + 4, t0: g.time, kind: 1 });
    done++;
  }
  return done;
}

// ---------- between games ----------

interface Ledger { sunk: Record<string, number>; rock: number[]; wood: number[]; raft: number[]; flood: number[] }

function load(mapName: string): Ledger {
  const blank: Ledger = { sunk: {}, rock: [], wood: [], raft: [], flood: [] };
  try {
    const raw = localStorage.getItem('upgrade-riv-' + mapName);
    return raw ? { ...blank, ...(JSON.parse(raw) as Partial<Ledger>) } : blank;
  } catch { return blank; }
}

// Stamp the river's remembered course onto a fresh map (pass null for a map
// with no memory: chaos), and work out the depths the game starts from.
export function riverFor(tiles: Uint8Array, mapName: string | null): River {
  const L: Ledger = mapName ? load(mapName) : { sunk: {}, rock: [], wood: [], raft: [], flood: [] };
  const ok = (i: number): boolean => i >= 0 && i < tiles.length;
  const soft = (t: number): boolean =>
    t === Tl.GRASS || t === Tl.DIRT || t === Tl.REED || t === Tl.TREE || t === Tl.STUMP;
  const rv: River = { depth: new Uint8Array(0), sunk: {}, land: {}, raft: [], flood: [] };
  for (const i of L.flood) if (ok(i) && soft(tiles[i])) { tiles[i] = Tl.WATER; rv.flood.push(i); }
  for (const i of L.rock) if (ok(i) && tiles[i] === Tl.WATER) { tiles[i] = Tl.PATH; rv.land[i] = 1; }
  for (const i of L.wood) if (ok(i) && tiles[i] === Tl.WATER) { tiles[i] = Tl.PATH; rv.land[i] = 2; }
  for (const i of L.raft) if (ok(i) && tiles[i] === Tl.WATER) { tiles[i] = Tl.RAFT; rv.raft.push(i); }
  rv.depth = waterDepths(tiles);
  for (const [k, n] of Object.entries(L.sunk)) {
    const i = +k;
    if (!ok(i) || !rv.depth[i]) continue;
    const took = Math.min(n, rv.depth[i] - 1);   // never silently fills: the last rock must be seen
    if (took > 0) { rv.depth[i] -= took; rv.sunk[i] = took; }
  }
  return rv;
}

// A finished game writes the river back. Rock is for ever; wood is rolled
// tile by tile. Call after bumpVisit, like saveDamage.
export function saveRiver(mapName: string, rv: River | undefined): void {
  if (!rv) return;
  let raw = 0;
  try { raw = parseInt(localStorage.getItem('upgrade-evo-' + mapName) ?? '0', 10) || 0; } catch { /* private mode */ }
  const rng = rngFor(mapName + '*RIV', raw);
  const stays = (): boolean => rng() < RIVER_CFG.woodKeep;
  const L: Ledger = { sunk: {}, rock: [], wood: [], raft: [], flood: [...new Set(rv.flood)] };
  for (const [k, n] of Object.entries(rv.sunk)) if (!rv.land[+k]) L.sunk[k] = n;
  for (const [k, kind] of Object.entries(rv.land).sort((a, b) => +a[0] - +b[0])) {
    if (kind === 1) L.rock.push(+k);
    else if (stays()) L.wood.push(+k);
  }
  for (const i of [...new Set(rv.raft)].sort((a, b) => a - b)) if (stays()) L.raft.push(i);
  try { localStorage.setItem('upgrade-riv-' + mapName, JSON.stringify(L)); } catch { /* private mode */ }
}
