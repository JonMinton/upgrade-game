// Game state and simulation.

import {
  Game, Ent, Input, World, START_TIER, WIN_TIER, SHARDS_PER_UPGRADE, CHANNEL_TIME, FINAL_CHANNEL_TIME,
  FACING_VECS, TILE, SCR_W, SCR_H, inSafe, screenOf, clamp, WORLD_W, WORLD_H,
  FREEZE_TIME, STAGGER_TIME, WORLD_TW, WORLD_TH, Tl, PUSH_CFG, DMG_CFG, DRAGGABLE, Bolt,
  DX4, DY4, TIERS, tierViewW, AXE_CFG,
} from './defs';
import { riverFor, sinkInto, River } from './river';
import {
  sxInit, sxUpdate, sxWell, sxParry, sxBolt, sxDerez, sxRitual, sxBonus, sxDawdle, sxFirePressed, sxSink,
} from './secrets';
import { glenTiles, worldFromTiles, moveEnt, solidTile, blocksBolt, tileAt, pushSlide } from './map';
import { ruleGenTiles } from './rulegen';
import { evolveTo, placePushstone, placeAxe, visitCount, rngFor, applyDamage } from './evolve';
import { updateRival } from './ai';
import { sfx, setMusicTier, SfxName } from './audio';

const SPEED = 64;
const BOLT_SPEED = 150;
const BOLT_LIFE = 0.9;
const RESPAWN_EVERY = 13;   // two more rungs on the ladder: the economy runs a little hotter
const MAX_GROUND_SHARDS = 10;

function makeEnt(x: number, y: number, rival: boolean): Ent {
  return {
    x, y, facing: 0, hp: 3, tier: START_TIER, shards: 0,
    cool: 0, channel: 0, inv: 0,
    stun: 0, wand: 'fire', onStation: false,
    animDist: 0, stepAcc: 0, homeX: x, homeY: y, rival,
  };
}

export function newGame(difficulty: 'easy' | 'hard' = 'easy', chaosSeed: number | null = null): Game {
  // Priority: chaos-mode roll > editor-staged map (localStorage) > default.
  // Named maps age between games (one CA generation per completed visit);
  // GLEN and chaos maps may also be offered a pushstone. Editor maps keep
  // their painted stones verbatim — hand-authored intent wins.
  let world: World;
  let mapName = 'GLEN';
  let river: River | undefined;
  if (chaosSeed != null) {
    const t = ruleGenTiles(chaosSeed);
    placePushstone(t, rngFor('PUSH:CHAOS', chaosSeed));
    placeAxe(t, rngFor('AXE:CHAOS', chaosSeed));
    river = riverFor(t, null);
    world = worldFromTiles(t);
    mapName = 'CHAOS';
  } else {
    try {
      const o = localStorage.getItem('upgrade-map');
      if (o) {
        const t = Uint8Array.from(JSON.parse(o) as number[]);
        mapName = (localStorage.getItem('upgrade-map-name') || 'CUSTOM').toUpperCase().slice(0, 6);
        const n = visitCount(mapName);
        evolveTo(t, mapName, n);
        applyDamage(t, mapName);
        river = riverFor(t, mapName);
        placeAxe(t, rngFor('AXE:' + mapName, n));
        world = worldFromTiles(t);
      } else {
        const t = glenTiles();
        const n = visitCount('GLEN');
        evolveTo(t, 'GLEN', n);
        applyDamage(t, 'GLEN');
        river = riverFor(t, 'GLEN');
        placePushstone(t, rngFor('PUSH:GLEN', n));
        placeAxe(t, rngFor('AXE:GLEN', n));
        world = worldFromTiles(t);
      }
    } catch {
      world = worldFromTiles(glenTiles());
    }
  }
  const g: Game = {
    mode: 'loading', difficulty, loadT: 0, time: 0, world,
    player: makeEnt(world.pHomeX, world.pHomeY, false),
    rival: makeEnt(world.rHomeX, world.rHomeY, true),
    bolts: [], shards: [], fx: [],
    berryCd: world.berrySpots.map(() => 0),
    respawn: RESPAWN_EVERY,
    msg: '', msgUntil: 0,
    push: null, drag: null, burns: [], dmg: {},
    river: river ?? riverFor(world.tiles, null), axeAt: world.tiles.indexOf(Tl.AXE), chops: {},
    ripple: -1, rippleFrom: START_TIER,
    ai: {
      state: 'forage', path: [], pathI: 0, repath: 0, lastX: 0, lastY: 0, stuck: 0,
      targetKey: '', interceptT: 0, coolUntil: 0, pauseUntil: 0, nearT: 0,
      bored: 0, visited: world.shrines.map(() => -999), wander: null, patrol: -1,
    },
    camX: 0, camY: SCR_H * 3,
    hinted3: false, endTime: 0, loseWhy: 'race', winWhy: 'transcend', winTier: WIN_TIER,
    maxTier: START_TIER, kills: 0, score: 0, scored: false, entryActive: false, entryName: '',
    mapName, chaosSeed, seedEntry: null, escArmUntil: 0,
  };
  // A modest starting scatter (4 shrines, spread across the map); the rest of
  // the economy comes from respawns, so neither racer can sprint the ladder.
  const n = world.shrines.length;
  for (const i of new Set([0, n >> 2, n >> 1, (3 * n) >> 2])) {
    const s = world.shrines[i];
    if (s) g.shards.push({ x: s.x * TILE + 4, y: s.y * TILE + 4 });
  }
  sxInit(g);
  return g;
}

export function msg(g: Game, text: string, dur = 2.5): void {
  g.msg = text;
  g.msgUntil = g.time + dur;
}

// SFX positioned relative to the player's ears; rival events bleed across screens.
function relSfx(g: Game, name: SfxName, tier: number, x: number, y: number, base = 1): void {
  const p = g.player;
  const d = Math.hypot(x - p.x, y - p.y);
  const same = screenOf(x, y).x === screenOf(p.x, p.y).x && screenOf(x, y).y === screenOf(p.x, p.y).y;
  const vol = same ? base : base * Math.max(0, 1 - d / 420) * 0.55;
  if (vol <= 0.02) return;
  sfx(name, tier, vol, clamp((x - p.x) / 320, -1, 1));
}

function setTier(g: Game, e: Ent, tier: number): void {
  const old = e.tier;
  e.tier = tier;
  if (!e.rival) {
    g.maxTier = Math.max(g.maxTier, tier);
    g.ripple = g.time;
    g.rippleFrom = old;
    setMusicTier(tier);
  }
}

// Arcade scoring: progress + aggression + victory + speed, doubled in hard mode.
export function finalScore(g: Game): number {
  let s = g.maxTier * 150 + g.kills * 75;
  if (g.mode === 'win') {
    s += g.winWhy === 'transcend' ? 500 : 250;
    s += Math.max(0, 780 - Math.floor(g.endTime));
  }
  s += sxBonus(g);
  if (g.difficulty === 'hard') s *= 2;
  return s;
}

function fire(g: Game, e: Ent, dx: number, dy: number): void {
  if (e.cool > 0 || inSafe(g.world, e.x, e.y)) return;
  if (e.wand === 'axe') { swing(g, e, dx, dy); return; }
  e.cool = 1.0;
  const d = Math.hypot(dx, dy) || 1;
  g.bolts.push({
    x: e.x + (dx / d) * 9, y: e.y + (dy / d) * 9,
    vx: (dx / d) * BOLT_SPEED, vy: (dy / d) * BOLT_SPEED,
    life: BOLT_LIFE, fromRival: e.rival, tier: e.tier, kind: e.wand,
  });
  relSfx(g, 'zap', e.tier, e.x, e.y);
}

// --- The axe: no bolt, just reach. It bites Kernagh harder than any wand,
// and a few blows will fell a tree into a log that hauls like a stone.
function swing(g: Game, e: Ent, dx: number, dy: number): void {
  const r = g.rival, C = AXE_CFG;
  e.cool = C.cool;
  g.fx.push({ x: e.x + dx * 8, y: e.y + dy * 8 - 3, t0: g.time, kind: 3 });
  const along = (r.x - e.x) * dx + (r.y - e.y) * dy;
  const across = Math.abs((r.x - e.x) * dy + (r.y - e.y) * dx);
  if (along > 0 && along <= C.reach * TILE + 4 && across <= 7 && r.inv <= 0 && !inSafe(g.world, r.x, r.y)) {
    r.hp -= C.damage;
    r.channel = 0;
    r.stun = Math.max(r.stun, STAGGER_TIME + 0.2);
    r.inv = 0.8;
    relSfx(g, 'hit', e.tier, r.x, r.y);
    sfx('chop', e.tier, 0.8);
    if (r.hp <= 0) derez(g, r);
    return;
  }
  const tx0 = Math.floor(e.x / TILE), ty0 = Math.floor(e.y / TILE);
  for (let k = 1; k <= C.reach; k++) {
    const tx = tx0 + dx * k, ty = ty0 + dy * k;
    const t = tileAt(g.world, tx, ty);
    if (tx < 0 || ty < 0 || tx >= WORLD_TW || ty >= WORLD_TH) break;
    if (t === Tl.TREE) {
      const i = ty * WORLD_TW + tx, chops = g.chops ?? (g.chops = {});
      chops[i] = (chops[i] ?? 0) + 1;
      sfx('chop', e.tier);
      if (chops[i] >= C.chops) {
        delete chops[i];
        g.world.tiles[i] = Tl.LOG;
        g.fx.push({ x: tx * TILE + 4, y: ty * TILE + 4, t0: g.time, kind: 1 });
        sfx('crack', e.tier, 0.8);
        msg(g, 'TIMBER! THE LOG CAN BE HAULED');
      }
      return;
    }
    if (solidTile(g.world, tx, ty) && t !== Tl.WATER) break;
  }
  sfx('step', e.tier, 0.8);   // a swing at nothing
}

// The axe goes back where it was found: swapped away at the pedestal, or
// dropped in a derez.
function returnAxe(g: Game): void {
  const p = g.player, i = g.axeAt ?? -1;
  if (p.wand !== 'axe') return;
  p.wand = 'fire';
  if (i >= 0 && g.world.tiles[i] === Tl.STUMP) g.world.tiles[i] = Tl.AXE;
}

// --- Combat scarring: bolts occasionally deform what they strike.

function onPlayerScreen(g: Game, x: number, y: number): boolean {
  const s = screenOf(x, y), q = screenOf(g.player.x, g.player.y);
  return s.x === q.x && s.y === q.y;
}

function ignite(g: Game, tx: number, ty: number): void {
  if (tx < 0 || ty < 0 || tx >= WORLD_TW || ty >= WORLD_TH) return;
  g.world.tiles[ty * WORLD_TW + tx] = Tl.BURN;
  // Scarred at ignition: even if the game ends mid-blaze, the tree is lost.
  g.dmg[ty * WORLD_TW + tx] = Tl.STUMP;
  g.burns.push({ tx, ty, until: g.time + DMG_CFG.burnSecs, next: g.time + 0.5 });
  relSfx(g, 'ignite', g.player.tier, tx * TILE + 4, ty * TILE + 4);
}

// A bolt that died on a solid tile may scar it: firewand kindles trees,
// icewand frost-splits stone — ordinary rocks into cleft boulders (which
// weather like any scar), standing stones into cracked stone (which never
// weathers: the circle keeps its battle scars forever).
function scorch(g: Game, b: Bolt): void {
  const tx = Math.floor(b.x / TILE), ty = Math.floor(b.y / TILE);
  if (tx < 0 || ty < 0 || tx >= WORLD_TW || ty >= WORLD_TH) return;
  const t = tileAt(g.world, tx, ty);
  if (b.kind === 'fire' && t === Tl.TREE && Math.random() < DMG_CFG.igniteP) {
    ignite(g, tx, ty);
    if (onPlayerScreen(g, b.x, b.y)) msg(g, 'THE TREE TAKES FLAME');
  } else if (b.kind === 'ice' && (t === Tl.ROCK || t === Tl.STONE)
    && Math.random() < DMG_CFG.crackP) {
    const i = ty * WORLD_TW + tx;
    const nt = t === Tl.ROCK ? Tl.CLEFT : Tl.CRACK;
    g.world.tiles[i] = nt;
    g.dmg[i] = nt;
    g.fx.push({ x: tx * TILE + 4, y: ty * TILE + 4, t0: g.time, kind: 0 });
    relSfx(g, 'crack', g.player.tier, tx * TILE + 4, ty * TILE + 4);
    if (onPlayerScreen(g, b.x, b.y)) msg(g, t === Tl.ROCK ? 'THE ROCK SPLITS' : 'THE STONE SPLITS');
  }
}

// Burning trees: creep to neighbours on a slow tick, then fall to stump.
function updateBurns(g: Game): void {
  for (let i = g.burns.length - 1; i >= 0; i--) {
    const b = g.burns[i];
    if (g.time >= b.next) {
      b.next += 0.5;
      // The cap keeps an unlucky valley from becoming a firestorm; the safe
      // home screens never burn.
      if (g.burns.length < 12) {
        for (let k = 0; k < 4; k++) {
          const nx = b.tx + DX4[k], ny = b.ty + DY4[k];
          if (tileAt(g.world, nx, ny) === Tl.TREE
            && !inSafe(g.world, nx * TILE + 4, ny * TILE + 4)
            && Math.random() < DMG_CFG.spreadP) {
            ignite(g, nx, ny);
          }
        }
      }
    }
    if (g.time >= b.until) {
      g.world.tiles[b.ty * WORLD_TW + b.tx] = Tl.STUMP;
      g.fx.push({ x: b.tx * TILE + 4, y: b.ty * TILE + 4, t0: g.time, kind: 1 });
      g.burns.splice(i, 1);
    }
  }
}

// Compass bearing from the player to the Standing Stones altar.
export function stonesBearing(g: Game): string {
  const dx = g.world.altarX - g.player.x, dy = g.world.altarY - g.player.y;
  let s = '';
  if (dy < -40) s += 'N'; else if (dy > 40) s += 'S';
  if (dx > 40) s += 'E'; else if (dx < -40) s += 'W';
  return s || 'HERE';
}

// Drop shards on nearby walkable tiles so they can never land in water/hedges.
function dropShards(g: Game, e: Ent): void {
  const tx0 = Math.floor(e.x / TILE), ty0 = Math.floor(e.y / TILE);
  let left = e.shards;
  for (let r = 0; r <= 4 && left > 0; r++) {
    for (let dy = -r; dy <= r && left > 0; dy++) {
      for (let dx = -r; dx <= r && left > 0; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        if (!solidTile(g.world, tx0 + dx, ty0 + dy)) {
          g.shards.push({ x: (tx0 + dx) * TILE + 4, y: (ty0 + dy) * TILE + 4 });
          left--;
        }
      }
    }
  }
}

function derez(g: Game, e: Ent): void {
  g.fx.push({ x: e.x, y: e.y, t0: g.time, kind: 0 });
  sxDerez(g, e);
  if (e.rival) g.kills++;
  // Derezzed at the very floor of history: that entity is finished.
  if (e.tier === 0) {
    sfx('derez', e.rival ? g.player.tier : 0, 1);
    g.mode = e.rival ? 'win' : 'lose';
    g.loseWhy = 'derez';
    g.winWhy = 'elimination';
    g.winTier = g.player.tier;
    g.endTime = g.time;
    return;
  }
  const hadAxe = !e.rival && e.wand === 'axe';
  if (hadAxe) returnAxe(g);
  const dropped = e.shards;
  dropShards(g, e);
  e.shards = 0;
  setTier(g, e, Math.max(0, e.tier - 1));
  e.x = e.homeX; e.y = e.homeY;
  e.hp = 3; e.inv = 2; e.channel = 0; e.stun = 0;
  relSfx(g, 'derez', e.tier, g.player.x, g.player.y);
  const loot = dropped > 0 ? ' - DROPS ' + '◆'.repeat(dropped) : '';
  msg(g, e.rival
    ? 'KERNAGH DEREZZED TO T' + e.tier + loot
    : 'DEREZZED! YOU FALL TO T' + e.tier + (hadAxe ? ' - THE AXE IS BACK IN ITS STUMP' : loot), 3);
}

function pickups(g: Game, e: Ent): void {
  if (e.shards >= SHARDS_PER_UPGRADE) return;
  for (let i = g.shards.length - 1; i >= 0; i--) {
    const s = g.shards[i];
    if (Math.hypot(s.x - e.x, s.y - e.y) < 10) {
      g.shards.splice(i, 1);
      e.shards++;
      relSfx(g, 'pickup', e.tier, s.x, s.y);
      if (e.rival) g.ai.pauseUntil = g.time + (g.difficulty === 'easy' ? 9 : 5) + sxDawdle(g);  // he potters a while
      if (!e.rival) {
        if (e.shards >= SHARDS_PER_UPGRADE && !g.hinted3) {
          g.hinted3 = true;
          msg(g, '3 SHARDS! THE STANDING STONES ARE ' + stonesBearing(g), 4);
        } else if (e.shards >= SHARDS_PER_UPGRADE) {
          msg(g, 'SHARDS 3/3 - STONES ARE ' + stonesBearing(g));
        } else {
          msg(g, 'SHARD ' + e.shards + '/3');
        }
      }
      if (e.shards >= SHARDS_PER_UPGRADE) break;
    }
  }
}

const BERRY_REGROW = 30;

function berryPickups(g: Game, e: Ent): void {
  if (e.hp >= 3) return;
  g.world.berrySpots.forEach((b, i) => {
    if (g.berryCd[i] > 0) return;
    if (Math.hypot(b.x * TILE + 4 - e.x, b.y * TILE + 4 - e.y) < 10) {
      g.berryCd[i] = BERRY_REGROW;
      e.hp = Math.min(3, e.hp + 1);
      relSfx(g, 'berry', e.tier, e.x, e.y);
      if (!e.rival) msg(g, 'BERRIES! +♥');
    }
  });
}

function ritual(g: Game, e: Ent, dt: number): void {
  const near = Math.hypot(e.x - g.world.altarX, e.y - g.world.altarY) < 24;
  if (near && e.shards >= SHARDS_PER_UPGRADE) {
    const needed = e.tier >= WIN_TIER ? FINAL_CHANNEL_TIME : CHANNEL_TIME;
    const before = e.channel;
    e.channel += dt;
    if (Math.floor(e.channel) > Math.floor(before)) {
      relSfx(g, 'ritual', e.tier, e.x, e.y);
    }
    if (e.channel >= needed) {
      e.channel = 0;
      e.shards = 0;
      g.fx.push({ x: g.world.altarX, y: g.world.altarY, t0: g.time, kind: 2 });
      relSfx(g, 'upgrade', e.tier, e.x, e.y);
      if (sxRitual(g, e)) return;
      if (e.tier >= WIN_TIER) {
        // The final upgrade: transcendence beyond the last rung of the ladder.
        g.mode = e.rival ? 'lose' : 'win';
        g.loseWhy = 'race';
        g.winWhy = 'transcend';
        g.winTier = g.player.tier;
        g.endTime = g.time;
        return;
      }
      setTier(g, e, e.tier + 1);
      msg(g, e.rival ? 'KERNAGH ASCENDS TO T' + e.tier + ' ' + tierName(e.tier)
        : 'UPGRADE! T' + e.tier + ' ' + tierName(e.tier), 3.5);
      if (e.tier >= WIN_TIER && !e.rival) {
        msg(g, 'ONE FINAL RITUAL REMAINS - 3 MORE SHARDS', 4);
      }
    }
  } else {
    e.channel = 0;
  }
}

function tierName(t: number): string {
  return TIERS[t].name;
}

// --- Shoving: FIRE held plus the single direction pointing directly INTO
// something that can give. Two things can: a draggable stone on the next
// tile (it grinds forward a tile at a time, onto plain ground only), and
// Kernagh while he is frozen solid (he slides ahead of the shover like a
// block of ice). Returns the walk-speed factor of the effort, or 0 when
// there is nothing ahead to shove — in which case FIRE just fires.
function shoveAhead(g: Game, ddx: number, ddy: number, dt: number): number {
  const p = g.player, r = g.rival;
  const grind = (): void => {
    const before = g.shoveT ?? 0;
    g.shoveT = before + dt;
    if (Math.floor(before / 0.45) !== Math.floor(g.shoveT / 0.45)) sfx('push', p.tier, 0.7);
  };
  // A frozen wizard dead ahead, square-on.
  const along = (r.x - p.x) * ddx + (r.y - p.y) * ddy;
  const across = Math.abs((r.x - p.x) * ddy + (r.y - p.y) * ddx);
  if (r.stun > 0.6 && along > 0 && along <= 13 && across <= 5) {
    const f = PUSH_CFG.dragFactorStone, step = SPEED * f * dt;
    if (moveEnt(g.world, r, ddx * step, ddy * step) > 0) {
      grind();
    } else {
      const wx = Math.floor((r.x + ddx * 5) / TILE), wy = Math.floor((r.y + ddy * 5) / TILE);
      if (tileAt(g.world, wx, wy) === Tl.WATER) sxSink(g, wx, wy);
    }
    return f;
  }
  // A stone on the tile ahead, with the wizard's shoulder actually against it.
  const ptx = Math.floor(p.x / TILE), pty = Math.floor(p.y / TILE);
  const stx = ptx + ddx, sty = pty + ddy;
  const t = tileAt(g.world, stx, sty);
  if (!DRAGGABLE.has(t)) return 0;
  const ntx = stx + ddx, nty = sty + ddy;
  const nt = tileAt(g.world, ntx, nty);
  const plain = nt === Tl.GRASS || nt === Tl.PATH || nt === Tl.DIRT || nt === Tl.REED;
  // Anything but a pushstone (which fords in its own way) can go in the river.
  const drink = nt === Tl.WATER && t !== Tl.PUSH;
  const onRival = Math.floor(r.x / TILE) === ntx && Math.floor(r.y / TILE) === nty;
  if ((!plain && !drink) || onRival) return 0;
  const f = t === Tl.PUSH ? PUSH_CFG.dragFactor : PUSH_CFG.dragFactorStone;
  const gap = ddx > 0 ? stx * TILE - p.x : ddx < 0 ? p.x - (stx + 1) * TILE
    : ddy > 0 ? sty * TILE - p.y : p.y - (sty + 1) * TILE;
  if (gap > 4.5) { g.shoveT = 0; return f; }   // still closing the last pixels
  if (!g.drag || g.drag.tx !== stx || g.drag.ty !== sty) {
    g.drag = { tx: stx, ty: sty, t, under: Tl.DIRT };
  }
  g.shoveT = (g.shoveT ?? 0) + dt;
  if (g.shoveT >= PUSH_CFG.shoveSecs * PUSH_CFG.dragFactorStone / f) {
    const T = g.world.tiles;
    T[sty * WORLD_TW + stx] = g.drag.under === Tl.GRASS ? Tl.DIRT : g.drag.under;
    g.shoveT = 0;
    if (drink) {
      g.drag = null;
      const how = sinkInto(g, ntx, nty, t === Tl.LOG);
      sfx(how === 'settle' ? 'pushdone' : 'splash', p.tier);
    } else {
      T[nty * WORLD_TW + ntx] = t;
      g.drag = { tx: ntx, ty: nty, t, under: nt };
      sfx('push', p.tier);
    }
  }
  return f;
}

export function update(g: Game, inp: Input, dt: number): void {
  if (g.mode !== 'play') return;
  g.time += dt;
  const p = g.player, r = g.rival;

  // --- Stone drag intent: FIRE held plus the single direction pointing
  // directly away from an adjacent draggable stone. Claimed before movement
  // (hauling slows the walk) and before firing (both hands are on the stone).
  let dragStone = -1, dragDx = 0, dragDy = 0;
  let shove = 0;   // walk-speed factor while shoving something ahead (0 = not shoving)
  if (inp.fire && p.stun <= 0) {
    const ddx = (inp.right ? 1 : 0) - (inp.left ? 1 : 0);
    const ddy = (inp.down ? 1 : 0) - (inp.up ? 1 : 0);
    if ((ddx === 0) !== (ddy === 0)) {
      const ptx = Math.floor(p.x / TILE), pty = Math.floor(p.y / TILE);
      const stx = ptx - ddx, sty = pty - ddy;
      const t = tileAt(g.world, stx, sty);
      if (DRAGGABLE.has(t)) {
        dragStone = t; dragDx = ddx; dragDy = ddy;
        if (!g.drag || g.drag.tx !== stx || g.drag.ty !== sty) {
          // A fresh grab: whatever the stone stood on originally is lost —
          // it leaves the bare socket every heaved stone leaves.
          g.drag = { tx: stx, ty: sty, t, under: Tl.DIRT };
        }
      } else {
        shove = shoveAhead(g, ddx, ddy, dt);
      }
    }
  }
  if (!shove) g.shoveT = 0;

  // --- Player movement (locked while frozen/staggered)
  let dx = p.stun > 0 ? 0 : (inp.right ? 1 : 0) - (inp.left ? 1 : 0);
  let dy = p.stun > 0 ? 0 : (inp.down ? 1 : 0) - (inp.up ? 1 : 0);
  if (dx && dy) { dx *= 0.7071; dy *= 0.7071; }
  const spd = shove ? SPEED * shove : dragStone < 0 ? SPEED
    : SPEED * (dragStone === Tl.PUSH ? PUSH_CFG.dragFactor : PUSH_CFG.dragFactorStone);
  if (dx || dy) {
    const m = moveEnt(g.world, p, dx * spd * dt, dy * spd * dt, r);
    p.animDist += m;
    p.stepAcc += m;
    p.facing = Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? 2 : 3) : (dy < 0 ? 1 : 0);
    if (p.stepAcc > 11) { p.stepAcc = 0; sfx('step', p.tier, 1); }
  }
  if (inp.fire && p.cool <= 0 && p.stun <= 0 && dragStone < 0 && !shove) {
    if (sxFirePressed(inp) && sxWell(g)) { /* the well answered */ }
    else if (inSafe(g.world, p.x, p.y)) { sfx('deny', p.tier, 0.7); p.cool = 0.4; }
    else { const v = FACING_VECS[p.facing]; fire(g, p, v[0], v[1]); }
  }

  // --- The stone follows the hauler: once the wizard has fully left the
  // adjacent tile, it grinds one tile after them. Grass it vacates is
  // stripped to bare earth; paths and earth keep their nature. It will only
  // settle on plain ground — never over a shrine, altar or base sigil.
  if (dragStone >= 0 && g.drag) {
    const ptx = Math.floor(p.x / TILE), pty = Math.floor(p.y / TILE);
    const gap = (ptx - g.drag.tx) * dragDx + (pty - g.drag.ty) * dragDy;
    const aligned = dragDx !== 0 ? pty === g.drag.ty : ptx === g.drag.tx;
    if (gap >= 2 && aligned) {
      const ntx = g.drag.tx + dragDx, nty = g.drag.ty + dragDy;
      const nt = tileAt(g.world, ntx, nty);
      const plain = nt === Tl.GRASS || nt === Tl.PATH || nt === Tl.DIRT || nt === Tl.REED;
      const onRival = Math.floor(r.x / TILE) === ntx && Math.floor(r.y / TILE) === nty;
      if (plain && !onRival) {
        const T = g.world.tiles;
        T[g.drag.ty * WORLD_TW + g.drag.tx] = g.drag.under === Tl.GRASS ? Tl.DIRT : g.drag.under;
        T[nty * WORLD_TW + ntx] = g.drag.t;
        g.drag = { tx: ntx, ty: nty, t: g.drag.t, under: nt };
        sfx('push', p.tier);
      }
    }
  }

  // --- The Void: the arena border is just trees, and trees burn. If a breach
  // has weathered open, the world simply ends at the world's end — stepping
  // onto the outermost ring is stepping out of the game.
  {
    const ptx = Math.floor(p.x / TILE), pty = Math.floor(p.y / TILE);
    if (ptx <= 0 || pty <= 0 || ptx >= WORLD_TW - 1 || pty >= WORLD_TH - 1) {
      g.mode = 'void';
      g.endTime = g.time;
      return;
    }
  }

  // --- Wand station: walk onto your village pedestal to swap fire <-> ice.
  // Latch on entering 10px, release only past 16px — the release radius must
  // EXCEED the trigger radius or walking in arms the latch before the trigger.
  const stD = Math.hypot(g.world.pStationX - p.x, g.world.pStationY - p.y);
  if (stD < 10 && !p.onStation) {
    p.onStation = true;
    const hadAxe = p.wand === 'axe';
    if (hadAxe) returnAxe(g); else p.wand = p.wand === 'fire' ? 'ice' : 'fire';
    sfx('wand', p.tier);
    msg(g, hadAxe ? 'FIREWAND - THE AXE RETURNS TO ITS STUMP'
      : p.wand === 'ice'
      ? 'ICEWAND - FREEZES BUT DOES NOT HARM'
      : 'FIREWAND - HARMS WITH A BRIEF STUN', 3);
  } else if (stD > 16) {
    p.onStation = false;
  }

  // --- The axe, if the valley has one this game: lean on its stump to take it.
  if ((g.axeAt ?? -1) >= 0 && p.wand !== 'axe' && g.world.tiles[g.axeAt!] === Tl.AXE) {
    const ax = (g.axeAt! % WORLD_TW) * TILE + 4, ay = Math.floor(g.axeAt! / WORLD_TW) * TILE + 4;
    if (Math.hypot(ax - p.x, ay - p.y) < 8.6) {
      g.world.tiles[g.axeAt!] = Tl.STUMP;
      p.wand = 'axe';
      p.cool = Math.max(p.cool, 0.4);
      sfx('wand', p.tier);
      msg(g, 'AN AXE! IT BITES DEEP - AND FELLS TREES', 4);
    }
  }

  // --- Pushstone: sustained, square-on shoving shifts the marked stone into
  // the river, fording it — permanently, for this game, for both wizards.
  // Only a direction that actually reaches water accumulates; anything else
  // is just leaning on a rock. Any interruption (release, diagonal, stun)
  // resets progress: the hold time IS the cost.
  let pushing = false;
  {
    const pdx = (inp.right ? 1 : 0) - (inp.left ? 1 : 0);
    const pdy = (inp.down ? 1 : 0) - (inp.up ? 1 : 0);
    if (p.stun <= 0 && !shove && (pdx === 0) !== (pdy === 0)) {
      const ptx = Math.floor(p.x / TILE) + pdx, pty = Math.floor(p.y / TILE) + pdy;
      if (tileAt(g.world, ptx, pty) === Tl.PUSH && pushSlide(g.world, ptx, pty, pdx, pdy)) {
        pushing = true;
        if (!g.push || g.push.tx !== ptx || g.push.ty !== pty || g.push.dx !== pdx || g.push.dy !== pdy) {
          g.push = { tx: ptx, ty: pty, dx: pdx, dy: pdy, t: 0 };
        }
        const before = g.push.t;
        g.push.t += dt;
        // Grind in effortful bursts rather than a continuous drone.
        if (Math.floor(before / 0.45) !== Math.floor(g.push.t / 0.45)) sfx('push', p.tier);
        if (g.push.t >= PUSH_CFG.holdSecs) {
          const slide = pushSlide(g.world, ptx, pty, pdx, pdy)!;
          const T = g.world.tiles;
          T[pty * WORLD_TW + ptx] = Tl.DIRT;   // the bare socket the stone left
          for (const cv of slide.carve) T[cv.y * WORLD_TW + cv.x] = Tl.PATH;
          const splash = slide.carve[0];
          g.fx.push({ x: splash.x * TILE + 4, y: splash.y * TILE + 4, t0: g.time, kind: 0 });
          sfx('pushdone', p.tier);
          msg(g, 'THE STONE SETTLES - A NEW FORD', 4);
          g.push = null;
        }
      }
    }
  }
  if (!pushing) g.push = null;

  // --- Rival
  updateRival(g, dt, (bx, by) => {
    fire(g, r, bx, by);
    if (g.difficulty === 'easy') r.cool = 1.8;   // slower trigger finger
  });
  if (r.stepAcc > 11) { r.stepAcc = 0; relSfx(g, 'step', r.tier, r.x, r.y, 0.9); }

  // --- Timers
  for (const e of [p, r]) {
    e.cool = Math.max(0, e.cool - dt);
    e.inv = Math.max(0, e.inv - dt);
    e.stun = Math.max(0, e.stun - dt);
  }

  // --- Bolts
  sxParry(g);
  for (let i = g.bolts.length - 1; i >= 0; i--) {
    const b = g.bolts[i];
    b.x += b.vx * dt; b.y += b.vy * dt; b.life -= dt;
    sxBolt(g, b);
    const gone = b.life <= 0 || blocksBolt(g.world, b.x, b.y) || inSafe(g.world, b.x, b.y);
    let hit = false;
    const victim = b.fromRival ? p : r;
    if (!gone && victim.inv <= 0 && !inSafe(g.world, victim.x, victim.y)
      && Math.hypot(b.x - victim.x, b.y - victim.y) < 8) {
      hit = true;
      victim.channel = 0;
      if (b.kind === 'ice') {
        // Icewand: harmless but freezes solid for a long moment.
        victim.stun = FREEZE_TIME;
        victim.inv = 0.4;
        relSfx(g, 'freeze', b.tier, b.x, b.y);
      } else {
        victim.hp--;
        victim.stun = Math.max(victim.stun, STAGGER_TIME);
        victim.inv = 0.8;
        relSfx(g, 'hit', b.tier, b.x, b.y);
        if (victim.hp <= 0) derez(g, victim);
      }
    }
    if (gone || hit) g.bolts.splice(i, 1);
    // A bolt spent on the land itself may deform it (never in a safe screen).
    if (gone && !hit && !inSafe(g.world, b.x, b.y)) scorch(g, b);
  }

  // --- Fires burn down (and sometimes creep)
  updateBurns(g);
  sxUpdate(g, inp);

  // --- Shards & berries: pickups + respawn
  pickups(g, p);
  pickups(g, r);
  berryPickups(g, p);
  berryPickups(g, r);
  for (let i = 0; i < g.berryCd.length; i++) g.berryCd[i] = Math.max(0, g.berryCd[i] - dt);
  g.respawn -= dt;
  if (g.respawn <= 0) {
    g.respawn = RESPAWN_EVERY;
    if (g.shards.length < MAX_GROUND_SHARDS) {
      const empty = g.world.shrines.filter(s =>
        !g.shards.some(sh => Math.hypot(sh.x - (s.x * TILE + 4), sh.y - (s.y * TILE + 4)) < 12));
      if (empty.length) {
        const s = empty[Math.floor(Math.random() * empty.length)];
        const sx = s.x * TILE + 4, sy = s.y * TILE + 4;
        g.shards.push({ x: sx, y: sy });
        g.fx.push({ x: sx, y: sy, t0: g.time, kind: 1 });
        relSfx(g, 'spawn', p.tier, sx, sy, 0.8);
      }
    }
  }

  // --- Rituals (including the final transcendence ritual at T5)
  ritual(g, p, dt);
  if (g.mode !== 'play') return;
  ritual(g, r, dt);
  if (g.mode !== 'play') return;

  // Gentle reminder while carrying a full set away from the altar.
  if (p.shards >= SHARDS_PER_UPGRADE && g.time > g.msgUntil
    && Math.hypot(p.x - g.world.altarX, p.y - g.world.altarY) > 120) {
    msg(g, (p.tier >= WIN_TIER ? 'THE FINAL RITUAL AWAITS ' : 'STONES ARE ')
      + stonesBearing(g), 2);
  }

  // --- FX cleanup
  for (let i = g.fx.length - 1; i >= 0; i--) {
    if (g.time - g.fx[i].t0 >= 1) g.fx.splice(i, 1);
  }

  // --- Camera: snap at Spectrum tiers (flick-screen), slide at T3+, and at
  // T7 let go of the screen grid altogether: a widescreen view that follows.
  const s = screenOf(p.x, p.y);
  let txc = clamp(s.x * SCR_W, 0, WORLD_W - SCR_W);
  let tyc = clamp(s.y * SCR_H, 0, WORLD_H - SCR_H);
  if (p.tier >= 7) {
    const vw = tierViewW(p.tier);
    txc = clamp(p.x - vw / 2, 0, WORLD_W - vw);
    tyc = clamp(p.y - SCR_H / 2, 0, WORLD_H - SCR_H);
  }
  if (p.tier <= 2) {
    g.camX = txc; g.camY = tyc;
  } else {
    const k = Math.min(1, dt * (p.tier >= 7 ? 5 : 9));
    g.camX += (txc - g.camX) * k;
    g.camY += (tyc - g.camY) * k;
    if (Math.abs(txc - g.camX) < 0.6) g.camX = txc;
    if (Math.abs(tyc - g.camY) < 0.6) g.camY = tyc;
  }
}
