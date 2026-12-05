// Shared constants and types.

import type { River } from './river';

export const TILE = 8;
export const SCR_TW = 32, SCR_TH = 22;           // tiles per screen (play area)
export const WORLD_SW = 6, WORLD_SH = 4;         // screens in world
export const WORLD_TW = SCR_TW * WORLD_SW;       // 192 tiles
export const WORLD_TH = SCR_TH * WORLD_SH;       // 88 tiles
export const SCR_W = SCR_TW * TILE;              // 256 px
export const SCR_H = SCR_TH * TILE;              // 176 px
export const CANVAS_W = 256, CANVAS_H = 192;     // + 16 px HUD
export const WORLD_W = WORLD_TW * TILE;
export const WORLD_H = WORLD_TH * TILE;

// Tile ids
export const Tl = {
  GRASS: 0, PATH: 1, TREE: 2, WATER: 3, REED: 4, WALL: 5,
  ROCK: 6, STONE: 7, ALTAR: 8, SHRINE: 9, WELL: 10, HUT: 11, BERRY: 12,
  DIRT: 13,
  // Home markers: walkable sigils that tell worldFromTiles where each
  // wizard's base is (spawn + safe screen + wand station nearby).
  PBASE: 14, RBASE: 15,
  RUIN: 16,   // crumbled masonry: solid, but grown in broken runs
  PUSH: 17,   // pushstone: shoved into a river (sustained push), it fords it
  STUMP: 18,  // burnt stump: what a tree leaves when fire takes it
  CRACK: 19,  // cracked stone: a standing stone split by icewand frost (permanent)
  BURN: 20,   // tree on fire: transient, in-game only (never persisted as-is)
  CLEFT: 21,  // split boulder: an ordinary rock frost-split by icewand
  ICE: 22,    // frozen water: transient, in-game only, walkable while it lasts
  AXE: 23,    // a stump with an axe left in it: solid until the axe is taken
  LOG: 24,    // a felled tree: solid, but it can be hauled and shoved like a stone
  RAFT: 25,   // a log afloat on deep water: one walkable tile of bridge
} as const;

export const SOLID = new Set<number>([
  Tl.TREE, Tl.WATER, Tl.WALL, Tl.ROCK, Tl.STONE, Tl.WELL, Tl.HUT, Tl.RUIN, Tl.PUSH,
  Tl.STUMP, Tl.CRACK, Tl.BURN, Tl.CLEFT, Tl.AXE, Tl.LOG,
]);

// Hot-path companions to SOLID and the 4-neighbour walk. Every flood fill and
// BFS in the codebase visits thousands of nodes; a `[[1,0],...] as const`
// literal costs five allocations per node and `SOLID.has()` a hashed lookup,
// where an indexed read is near-free. Keep SOLID_LUT in sync with SOLID.
export const DX4 = [1, -1, 0, 0] as const;
export const DY4 = [0, 0, 1, -1] as const;
export const SOLID_LUT = new Uint8Array(32);
for (const t of SOLID) SOLID_LUT[t] = 1;

// Pushstone tuning — mutable at runtime (window.__push) for playtesting.
export const PUSH_CFG = {
  holdSecs: 4,    // sustained push required before the stone gives
  maxSlide: 4,    // clear tiles the stone may roll before reaching water
  maxSpan: 5,     // widest water run a single stone can ford
  dragFactor: 0.25,        // hauling a pushstone: fraction of normal walk speed
  dragFactorStone: 0.34,   // ordinary stones are lighter: roughly one third
  shoveSecs: 0.25,         // leaning on an ordinary stone before it grinds forward a tile
};

// Tiles a wizard can haul by walking backwards-ish: hold FIRE plus the
// direction directly away from an adjacent stone. Pushstones are the
// heaviest; ordinary rock and standing stones (cracked or whole) drag a
// little faster. The same stones can be shoved: FIRE plus the direction
// directly INTO one.
export const DRAGGABLE = new Set<number>([Tl.PUSH, Tl.ROCK, Tl.STONE, Tl.CRACK, Tl.CLEFT, Tl.LOG]);

// The axe — mutable at runtime (window.__axe) for playtesting.
export const AXE_CFG = {
  chance: 1 / 3,   // per game: is there an axe in the valley at all?
  reach: 2,        // tiles ahead a swing carries (1 = point-blank only)
  damage: 2,       // hearts taken from Kernagh per blow (a firewand bolt takes 1)
  chops: 3,        // blows to fell a tree
  cool: 0.6,       // seconds between swings
};

// Combat scarring — mutable at runtime (window.__dmg) for playtesting.
// In-game: bolts occasionally deform what they strike. Between games: the
// scars weather (seeded rolls, one per completed game on the map).
export const DMG_CFG = {
  igniteP: 0.07,     // firewand bolt on a tree -> it catches
  spreadP: 0.02,     // per burning tree, per neighbour tree, per half-second
  burnSecs: 4.5,     // how long a tree burns before falling to stump
  crackP: 0.06,      // icewand bolt on a rock or standing stone -> it splits
  stumpStay: 0.70, stumpPush: 0.07,                     // rest decays to earth
  // Split boulders (CLEFT) weather by these rates; cracked standing stones
  // (CRACK) never weather at all — the circle keeps its battle scars.
  crackStay: 0.60, crackRuin: 0.15, crackPush: 0.05,    // rest decays to earth
  ruinCrumble: 0.03,   // ruins (grown or scarred) slump to earth, slowly
};

export const START_TIER = 1;
export const WIN_TIER = 7;
export const TIERS = [
  { name: '1979 MONO', quant: 8 },
  { name: 'SPECTRUM 48K', quant: 4 },
  { name: 'SPECTRUM 128', quant: 2 },
  { name: 'C64', quant: 1 },
  { name: '16-BIT ST', quant: 1 },
  { name: 'AMIGA', quant: 1 },
  { name: 'PENTIUM SVGA', quant: 1 },
  { name: 'SHADER GPU', quant: 1 },
];

// Tiers 6+ render above the 256x192 logical grid: device pixels per logical
// pixel, and the logical view width (T7 goes widescreen). Everything below
// T6 is 1:1 at 256 wide.
export const HI_TIER = 6;
export function tierScale(t: number): number { return t >= 7 ? 4 : t >= 6 ? 2.5 : 1; }
export function tierViewW(t: number): number { return t >= 7 ? 320 : 256; }

export const SHARDS_PER_UPGRADE = 3;
export const CHANNEL_TIME = 3;
export const FINAL_CHANNEL_TIME = 5;   // the transcendence ritual takes longer

// Spectrum palette: 0-7 normal, 8-15 BRIGHT
export const SPECTRUM = [
  '#000000', '#0000d7', '#d70000', '#d700d7', '#00d700', '#00d7d7', '#d7d700', '#d7d7d7',
  '#000000', '#0000ff', '#ff0000', '#ff00ff', '#00ff00', '#00ffff', '#ffff00', '#ffffff',
];

// [ink, paper] attribute for each tile type at Spectrum tiers.
// Black paper throughout: the Spectrum didn't advertise its limitations.
export const TILE_ATTR: [number, number][] = [];
TILE_ATTR[Tl.GRASS] = [4, 0];
TILE_ATTR[Tl.PATH] = [6, 0];
TILE_ATTR[Tl.TREE] = [12, 0];
TILE_ATTR[Tl.WATER] = [15, 1];
TILE_ATTR[Tl.REED] = [12, 0];
TILE_ATTR[Tl.WALL] = [7, 0];
TILE_ATTR[Tl.ROCK] = [7, 0];
TILE_ATTR[Tl.STONE] = [15, 0];
TILE_ATTR[Tl.ALTAR] = [13, 0];
TILE_ATTR[Tl.SHRINE] = [14, 0];
TILE_ATTR[Tl.WELL] = [7, 0];
TILE_ATTR[Tl.HUT] = [10, 0];
TILE_ATTR[Tl.BERRY] = [4, 0];
TILE_ATTR[Tl.DIRT] = [0, 0];   // bare earth: pure void at Spectrum tiers
TILE_ATTR[Tl.PBASE] = [13, 0];
TILE_ATTR[Tl.RBASE] = [11, 0];
TILE_ATTR[Tl.RUIN] = [7, 0];
TILE_ATTR[Tl.PUSH] = [11, 0];   // bright magenta: the one stone that isn't stone-coloured
TILE_ATTR[Tl.STUMP] = [7, 0];   // charcoal-grey remains of a burnt tree
TILE_ATTR[Tl.CRACK] = [7, 0];   // a split menhir loses its BRIGHT
TILE_ATTR[Tl.BURN] = [10, 0];   // bright red base; render flickers it yellow
TILE_ATTR[Tl.CLEFT] = [7, 0];   // a split boulder: rock-grey, like its whole kin
TILE_ATTR[Tl.ICE] = [1, 15];    // blue cracks on bright white
TILE_ATTR[Tl.AXE] = [14, 0];    // bright yellow: something here is worth having
TILE_ATTR[Tl.LOG] = [6, 0];     // dull yellow timber
TILE_ATTR[Tl.RAFT] = [6, 1];    // timber on the river's blue

// C64 palette (Pepto's measured VIC-II values). The VIC-II fixed the chroma
// amplitude in hardware, so nothing on a C64 was ever fully saturated —
// T3 must draw from these 16 colours and nothing else.
export const C64 = {
  black: '#000000', white: '#ffffff', red: '#68372b', cyan: '#70a4b2',
  purple: '#6f3d86', green: '#588d43', blue: '#352879', yellow: '#b8c76f',
  orange: '#6f4f25', brown: '#433900', lightRed: '#9a6759', darkGrey: '#444444',
  grey: '#6c6c6c', lightGreen: '#9ad284', lightBlue: '#6c5eb5', lightGrey: '#959595',
} as const;

// Direct-render colour themes for tiers 3..5
export interface Theme {
  grass: string; grass2: string; path: string; path2: string;
  trunk: string; tree1: string; tree2: string; tree3: string;
  water: string; water2: string; water3: string; reed: string;
  wall: string; wallDark: string; hut: string; hutDark: string;
  rock: string; rockHi: string; stone: string; stoneHi: string;
  altarPad: string; altarGlow: string; shrineGlow: string;
  hudBg: string; hudFg: string; hudAccent: string;
}

export const THEME: Record<number, Theme> = {
  // T3 is built strictly from the C64 palette. Trees shade with dark
  // olive-brown against mossy green (the Last Ninja trick — the VIC-II
  // had no dark green). HUD is the boot-screen combo: light blue on blue.
  3: {
    grass: C64.green, grass2: C64.brown, path: C64.yellow, path2: C64.orange,
    trunk: C64.orange, tree1: C64.brown, tree2: C64.green, tree3: C64.lightGreen,
    water: C64.blue, water2: C64.lightBlue, water3: C64.cyan, reed: C64.lightGreen,
    wall: C64.lightGrey, wallDark: C64.grey, hut: C64.lightRed, hutDark: C64.red,
    rock: C64.grey, rockHi: C64.lightGrey, stone: C64.lightGrey, stoneHi: C64.white,
    altarPad: C64.darkGrey, altarGlow: C64.cyan, shrineGlow: C64.yellow,
    hudBg: C64.blue, hudFg: C64.lightBlue, hudAccent: C64.yellow,
  },
  4: {
    grass: '#4da03e', grass2: '#3f8c33', path: '#d0ac60', path2: '#b8964e',
    trunk: '#8f5e2e', tree1: '#245c1a', tree2: '#357a24', tree3: '#4d9c36',
    water: '#2e55b8', water2: '#6f96e8', water3: '#a8c4f8', reed: '#96cc60',
    wall: '#a2a2ae', wallDark: '#70707c', hut: '#b0663c', hutDark: '#804828',
    rock: '#82828c', rockHi: '#b0b0ba', stone: '#bcbcc6', stoneHi: '#e6e6ee',
    altarPad: '#20222e', altarGlow: '#5fe0ee', shrineGlow: '#ffd84a',
    hudBg: '#141420', hudFg: '#f0f0f4', hudAccent: '#ffd84a',
  },
  5: {
    grass: '#3f9c44', grass2: '#358a3a', path: '#d8b468', path2: '#c0a058',
    trunk: '#96622f', tree1: '#1d5618', tree2: '#2e7a22', tree3: '#4aa634',
    water: '#2350c0', water2: '#5c8cec', water3: '#9cc0ff', reed: '#8ed05e',
    wall: '#a8aab8', wallDark: '#747684', hut: '#b86c40', hutDark: '#864c2a',
    rock: '#84889a', rockHi: '#b4b8ca', stone: '#c2c4d2', stoneHi: '#f0f2fc',
    altarPad: '#1c2030', altarGlow: '#54e8f8', shrineGlow: '#ffe060',
    hudBg: '#181828', hudFg: '#f6f6fa', hudAccent: '#ffe060',
  },
  // T6/T7 world art lives in hires.ts; these entries colour the shared
  // paths (FX, end screens, legacy fallbacks). T6 wears the Win95 desktop.
  6: {
    grass: '#3c8c3c', grass2: '#2f7a33', path: '#c8a860', path2: '#a88c4c',
    trunk: '#7a5230', tree1: '#1c4c1c', tree2: '#2c6c24', tree3: '#48903c',
    water: '#2048a8', water2: '#4878d8', water3: '#90b8f0', reed: '#88c058',
    wall: '#a0a0a8', wallDark: '#686870', hut: '#a86038', hutDark: '#784424',
    rock: '#808088', rockHi: '#b0b0b8', stone: '#b8b8c0', stoneHi: '#e8e8f0',
    altarPad: '#202030', altarGlow: '#50e0f0', shrineGlow: '#ffd850',
    hudBg: '#008080', hudFg: '#ffffff', hudAccent: '#ffff60',
  },
  7: {
    grass: '#4a9a48', grass2: '#3c8840', path: '#d4b474', path2: '#b89858',
    trunk: '#805a34', tree1: '#1a4a20', tree2: '#2a7030', tree3: '#58a848',
    water: '#1c4cb0', water2: '#5890e8', water3: '#b0d4ff', reed: '#98d068',
    wall: '#a8acb8', wallDark: '#6c7080', hut: '#b87044', hutDark: '#80482c',
    rock: '#868c9c', rockHi: '#bcc2d2', stone: '#c4c8d6', stoneHi: '#f4f6ff',
    altarPad: '#181c2c', altarGlow: '#60f0ff', shrineGlow: '#ffe470',
    hudBg: '#0c1220', hudFg: '#f4f8ff', hudAccent: '#ffe470',
  },
};

// Avatar colours for direct rendering
export interface Bands { hat: string; skin: string; robe: string; boots: string }
export const PLAYER_BANDS: Bands = { hat: '#2b3fd6', skin: '#f2c99a', robe: '#3e5be8', boots: '#3a2416' };
export const RIVAL_BANDS: Bands = { hat: '#8c1e3c', skin: '#e8b98a', robe: '#c23048', boots: '#2b1a10' };
// Two-colour Spectrum sprites: [head ink, body ink]
export const PLAYER_INKS: [number, number] = [15, 13];  // white head, cyan body
export const RIVAL_INKS: [number, number] = [14, 11];   // yellow head, magenta body
export const BOLT_INK = 14;     // bright yellow
export const SHARD_INK = 13;    // bright cyan

export interface Vec { x: number; y: number }

export type Wand = 'fire' | 'ice' | 'axe';

export interface Ent {
  x: number; y: number; facing: number;   // 0 down 1 up 2 left 3 right
  hp: number; tier: number; shards: number;
  cool: number; channel: number; inv: number;
  stun: number;                 // frozen/staggered: no moving, no firing
  wand: Wand; onStation: boolean;
  animDist: number; stepAcc: number;
  homeX: number; homeY: number; rival: boolean;
}

export interface Bolt {
  x: number; y: number; vx: number; vy: number; life: number;
  fromRival: boolean; tier: number; kind: Wand;
}

export const FREEZE_TIME = 3.5;   // icewand freeze
export const STAGGER_TIME = 0.4;  // firewand stun
export interface Shard { x: number; y: number }
export interface Fx { x: number; y: number; t0: number; kind: number } // 0 derez, 1 spawn, 2 upgrade, 3 axe swing

export interface World {
  tiles: Uint8Array;
  shrines: Vec[];              // tile coords
  berrySpots: Vec[];           // tile coords of berry bushes
  altarX: number; altarY: number;   // px
  pHomeX: number; pHomeY: number;
  rHomeX: number; rHomeY: number;
  pStationX: number; pStationY: number;   // wand stations (px), near each home
  rStationX: number; rStationY: number;
  pSafe: Vec; rSafe: Vec;      // safe (combat-free) screen coords per base
}

export interface RivalAI {
  state: string; path: Vec[]; pathI: number; repath: number;
  lastX: number; lastY: number; stuck: number; targetKey: string;
  interceptT: number; coolUntil: number; pauseUntil: number;
  nearT: number;   // continuous time spent close to the player (encounter cap)
  bored: number;   // seconds spent idling with nothing to do; drains while walking
  visited: number[];  // per shrine: last game time he stood on it (patrol memory)
  wander: Vec | null; // pottering destination while dawdling or bored
  patrol: number;     // shrine index he has committed to walking to (-1 none)
}

export type Difficulty = 'easy' | 'hard';

export interface Game {
  mode: 'loading' | 'title' | 'play' | 'win' | 'lose' | 'void';
  // Bookkeeping owned by src/secrets.ts (optional: tools build bare Games).
  sx?: Record<string, number>;
  ice?: { i: number; until: number }[];
  ghost?: Ent;
  crash?: { tier: number; at: number };
  difficulty: Difficulty;
  loadT: number;
  time: number; world: World;
  player: Ent; rival: Ent;
  bolts: Bolt[]; shards: Shard[]; fx: Fx[];
  berryCd: number[];           // per berry spot: >0 means eaten, regrowing
  respawn: number;
  msg: string; msgUntil: number;
  ripple: number; rippleFrom: number;   // ripple start time (-1 off), previous tier
  ai: RivalAI;
  camX: number; camY: number;
  hinted3: boolean;
  endTime: number;
  loseWhy: 'race' | 'derez' | 'haunt';
  winWhy: 'transcend' | 'elimination' | 'circle';
  winTier: number;   // player tier at the moment of victory (styles the partial screen)
  maxTier: number;   // highest tier the player reached this game
  kills: number;     // times Kernagh was derezzed
  score: number; scored: boolean;
  entryActive: boolean; entryName: string;   // hi-score initials entry
  mapName: string;   // which map this game is played on (tags score entries)
  chaosSeed: number | null;   // set when playing a procedurally-rolled map
  seedEntry: string | null;   // title-screen seed input in progress (null = closed)
  escArmUntil: number;        // in-play quit confirm: ESC again before this g.time exits
  cheatMsgUntil?: number;     // title flashes the unlock-all confirmation until this wall-clock time
  // Player's in-progress pushstone shove (null when not pushing).
  push: { tx: number; ty: number; dx: number; dy: number; t: number } | null;
  // Stone-drag bookkeeping: the stone's tile, its tile type, and what it is
  // currently sitting on (restored — grass downgraded to earth — when it
  // steps). Survives release so a re-grab doesn't forget a covered path.
  drag: { tx: number; ty: number; t: number; under: number } | null;
  shoveT?: number;   // seconds spent leaning into the current shove
  river?: River;     // hidden water depths and this game's changes to the river (src/river.ts)
  axeAt?: number;    // tile index of the stump the axe belongs to (-1: no axe this game)
  chops?: Record<number, number>;   // axe blows landed per tree tile
  // Trees currently on fire: burn-out deadline and next spread-roll time.
  burns: { tx: number; ty: number; until: number; next: number }[];
  // Permanent scars earned this game (tile index -> tile), persisted to the
  // map's damage ledger when the game completes.
  dmg: Record<number, number>;
}

export interface Input { up: boolean; down: boolean; left: boolean; right: boolean; fire: boolean }

export const FACING_VECS: [number, number][] = [[0, 1], [0, -1], [-1, 0], [1, 0]];

export function screenOf(x: number, y: number): Vec {
  return { x: Math.floor(x / SCR_W), y: Math.floor(y / SCR_H) };
}

export function inSafe(w: World, x: number, y: number): boolean {
  const s = screenOf(x, y);
  return (s.x === w.pSafe.x && s.y === w.pSafe.y) || (s.x === w.rSafe.x && s.y === w.rSafe.y);
}

export function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}
