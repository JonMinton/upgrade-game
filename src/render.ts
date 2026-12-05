// All rendering. Two pipelines:
//  - Attribute pipeline (env tiers 0-2): 1-bit bitmap + 8x8 attribute cells,
//    with genuine colour clash at T1.
//  - Direct pipeline (env tiers 3-5): full-colour canvas drawing.
//  - PC pipeline (env tiers 6-7): hires.ts, above the 256x192 grid. This file
//    owns the canvas: it resizes it to the tier being shown, sets the scale
//    transform and font mode, and composites the upgrade ripple across sizes.
// Avatars always render at their OWN tier, whatever the environment tier.

import {
  Game, Ent, SCR_W, SCR_H, SCR_TW, SCR_TH, CANVAS_W, CANVAS_H, TILE, Tl, TIERS,
  SPECTRUM, C64, TILE_ATTR, THEME, Theme, PLAYER_BANDS, RIVAL_BANDS, Bands,
  PLAYER_INKS, RIVAL_INKS, BOLT_INK, SHARD_INK, CHANNEL_TIME, PUSH_CFG, clamp, screenOf,
  HI_TIER, WIN_TIER, FINAL_CHANNEL_TIME, tierScale, tierViewW,
} from './defs';
import { hiresRender, drawHiAvatar, drawHudHi } from './hires';
import { sxOverlay, sxTitleScreen, sxYears, sxWorld, sxEndScreen } from './secrets';
import { tileAt } from './map';
import {
  PATTERNS, GRASS_ALT, BOLT_PATS, shardPat, wizMask, bandOfRow,
  BERRY_DOTS, WAND_FIRE, WAND_ICE, WAND_AXE, SHARD_TAPE, BURN_TILE,
} from './sprites';
import { drawText, textWidth, setFontMode } from './font';
import { filteredScores, activeMapFilter } from './hiscores';

// Pulsing diamond burst for T0 shard signalling (16x16).
const BURST = (() => {
  const m = new Uint8Array(256);
  for (let r = 0; r < 16; r++) {
    for (let c = 0; c < 16; c++) {
      const d = Math.abs(r - 7.5) + Math.abs(c - 7.5);
      if (d >= 6 && d <= 8) m[r * 16 + c] = 1;
    }
  }
  return m;
})();

// Logical width of the canvas for the frame being drawn (256, or 320 at T7).
let VW = CANVAS_W;

const bmp = new Uint8Array(SCR_W * SCR_H);
const inkA = new Uint8Array(SCR_TW * SCR_TH);
const papA = new Uint8Array(SCR_TW * SCR_TH);

let img: ImageData | null = null;
let px32: Uint32Array | null = null;
// Upgrade-ripple compositing buffers. Created eagerly with their contexts:
// lazy creation would land on the first upgrade, the frame with the most
// work already in it.
const offA = document.createElement('canvas');
const offB = document.createElement('canvas');
offA.width = SCR_W; offA.height = SCR_H;
offB.width = SCR_W; offB.height = SCR_H;
const offACtx = offA.getContext('2d')!;
const offBCtx = offB.getContext('2d')!;
let rippleSnapAt = -1;   // which g.ripple offA currently holds

// Cloud-shadow sprite, pre-rendered at full opacity and stamped with
// globalAlpha per tier — createRadialGradient every frame is allocator churn.
const cloudSprite = document.createElement('canvas');
cloudSprite.width = 160; cloudSprite.height = 160;
{
  const cc = cloudSprite.getContext('2d')!;
  const grad = cc.createRadialGradient(80, 80, 8, 80, 80, 80);
  grad.addColorStop(0, 'rgba(0,0,32,1)');
  grad.addColorStop(1, 'rgba(0,0,32,0)');
  cc.fillStyle = grad;
  cc.fillRect(0, 0, 160, 160);
}

const SPEC_ABGR = SPECTRUM.map(h => {
  const r = parseInt(h.slice(1, 3), 16), g = parseInt(h.slice(3, 5), 16), b = parseInt(h.slice(5, 7), 16);
  return (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
});
const WHITE_ABGR = 0xffffffff;
const BLACK_ABGR = 0xff000000;

function hash(i: number, s: number): number {
  let h = (i * 374761393 + s * 668265263) | 0;
  h = (h ^ (h >> 13)) * 1274126177;
  return ((h ^ (h >> 16)) >>> 0) / 4294967296;
}

// ---------- attribute pipeline helpers ----------

function stampPat(px: number, py: number, rows: number[]): void {
  for (let r = 0; r < 8; r++) {
    const y = py + r;
    if (y < 0 || y >= SCR_H) continue;
    const bits = rows[r];
    if (!bits) continue;
    for (let b = 0; b < 8; b++) {
      if (bits & (0x80 >> b)) {
        const x = px + b;
        if (x >= 0 && x < SCR_W) bmp[y * SCR_W + x] = 1;
      }
    }
  }
}

function stampMask16(px: number, py: number, m: Uint8Array): void {
  for (let r = 0; r < 16; r++) {
    const y = py + r;
    if (y < 0 || y >= SCR_H) continue;
    for (let c = 0; c < 16; c++) {
      if (m[r * 16 + c]) {
        const x = px + c;
        if (x >= 0 && x < SCR_W) bmp[y * SCR_W + x] = 1;
      }
    }
  }
}

function overrideInk(px: number, py: number, w: number, h: number, ink: number): void {
  const cx0 = Math.max(0, px >> 3), cy0 = Math.max(0, py >> 3);
  const cx1 = Math.min(SCR_TW - 1, (px + w - 1) >> 3), cy1 = Math.min(SCR_TH - 1, (py + h - 1) >> 3);
  for (let cy = cy0; cy <= cy1; cy++) {
    for (let cx = cx0; cx <= cx1; cx++) inkA[cy * SCR_TW + cx] = ink;
  }
}

function quantPos(v: number, tier: number): number {
  const q = TIERS[tier].quant;
  return Math.floor(v / q) * q;
}

function drawMaskPixels(
  c: CanvasRenderingContext2D, m: Uint8Array, px: number, py: number,
  colorOf: (row: number) => string,
): void {
  let last = '';
  for (let r = 0; r < 16; r++) {
    const col = colorOf(r);
    for (let cc = 0; cc < 16; cc++) {
      if (m[r * 16 + cc]) {
        if (col !== last) { c.fillStyle = col; last = col; }
        c.fillRect(px + cc, py + r, 1, 1);
      }
    }
  }
}

// Draw an 8-byte pattern directly to the canvas (direct pipeline + UI icons).
function drawPat(
  c: CanvasRenderingContext2D, rows: number[], x: number, y: number, color: string, scale = 1,
): void {
  c.fillStyle = color;
  for (let r = 0; r < 8; r++) {
    for (let b = 0; b < 8; b++) {
      if (rows[r] & (0x80 >> b)) c.fillRect(x + b * scale, y + r * scale, scale, scale);
    }
  }
}

function entFrame(e: Ent): number {
  return Math.floor(e.animDist / 12) % 2;
}

function entBob(e: Ent, moving = true): number {
  if (!moving) return 0;
  if (e.tier >= 4) return Math.round(Math.sin(e.animDist / 4));
  if (e.tier >= 2) return Math.floor(e.animDist / 6) % 2;
  return 0;
}

function invisible(g: Game, e: Ent): boolean {
  return e.inv > 0 && e.stun <= 0.6 && Math.floor(g.time * 12) % 2 === 0;
}

// A long stun is a freeze (icewand); a short one is just a stagger.
function frozen(e: Ent): boolean {
  return e.stun > 0.6;
}

// ---------- avatars ----------

// Vertical sprite anchor: the collision box is ±3px around (e.x, e.y), and the
// view is 3/4-perspective, so the mask's boot soles (row 15) must sit on the
// box's bottom edge — sy = e.y - 12 puts row 15 at e.y + 3. Drawn centred
// (e.y - 8) the boots trail 4px below the box: they sink into any solid tile
// approached from above and can never reach one approached from below.
const AVA_YOFF = 12;

function drawAvatarDirect(c: CanvasRenderingContext2D, e: Ent, sx: number, sy: number): void {
  if (e.tier >= HI_TIER) { drawHiAvatar(c, e, sx, sy); return; }
  const bands: Bands = e.rival ? RIVAL_BANDS : PLAYER_BANDS;
  const m = wizMask(e.facing, entFrame(e));
  const bob = entBob(e);
  if (e.tier >= 4) {
    c.fillStyle = 'rgba(0,0,0,0.28)';
    c.beginPath();
    c.ellipse(sx + 8, sy + 15.5, 6, 2, 0, 0, Math.PI * 2);
    c.fill();
  }
  drawMaskPixels(c, m, sx, sy - bob, r => bands[bandOfRow(r)]);
  if (frozen(e)) {
    c.fillStyle = 'rgba(140,224,255,0.5)';
    c.fillRect(sx - 1, sy - 2, 18, 19);
  }
  if (e.channel > 0) drawChannelBar(c, e, sx, sy, '#ffffff');
}

function drawAvatarBlocky(c: CanvasRenderingContext2D, e: Ent, sx: number, sy: number): void {
  // A low-tier avatar seen inside a high-tier world: chunky two-colour relic.
  const m = wizMask(e.facing, e.tier === 0 ? 0 : entFrame(e));
  const [headInk, bodyInk] = e.rival ? RIVAL_INKS : PLAYER_INKS;
  drawMaskPixels(c, m, sx + 1, sy + 1, () => '#000000');
  drawMaskPixels(c, m, sx, sy,
    r => frozen(e) ? '#8ce0ff' : SPECTRUM[e.tier === 0 ? 7 : r < 8 ? headInk : bodyInk]);
  if (e.channel > 0) drawChannelBar(c, e, sx, sy, SPECTRUM[headInk]);
}

// Any wizard below the PC tiers, drawn into whatever world is on screen.
export function drawLegacyAvatar(c: CanvasRenderingContext2D, e: Ent, camX: number, camY: number): void {
  if (e.tier <= 2) {
    drawAvatarBlocky(c, e, quantPos(e.x - 8, e.tier) - Math.round(camX), Math.round(quantPos(e.y - AVA_YOFF, e.tier) - camY));
  } else {
    drawAvatarDirect(c, e, Math.round(e.x - 8 - camX), Math.floor(e.y - AVA_YOFF - camY));
  }
}

function drawChannelBar(c: CanvasRenderingContext2D, e: Ent, sx: number, sy: number, col: string): void {
  const need = e.tier >= WIN_TIER ? FINAL_CHANNEL_TIME : CHANNEL_TIME;
  const w = Math.floor(clamp(e.channel / need, 0, 1) * 16);
  c.fillStyle = '#000000';
  c.fillRect(sx, sy - 5, 16, 3);
  c.fillStyle = col;
  c.fillRect(sx + 1, sy - 4, Math.max(1, w - 2), 1);
}

// ---------- attribute pipeline (env tier 0-2) ----------

function attrRender(c: CanvasRenderingContext2D, g: Game, envTier: number): void {
  const w = g.world;
  const camX = Math.round(g.camX), camY = Math.round(g.camY);
  const camTx = camX >> 3, camTy = camY >> 3;
  bmp.fill(0);

  for (let cy = 0; cy < SCR_TH; cy++) {
    for (let cx = 0; cx < SCR_TW; cx++) {
      const tx = camTx + cx, ty = camTy + cy;
      const t = tileAt(w, tx, ty);
      const pat = t === Tl.GRASS && ((tx + ty) & 1) ? GRASS_ALT
        : t === Tl.BURN ? BURN_TILE[Math.floor(g.time * 9 + tx) % 2]
        : PATTERNS[t];
      // At T0 the shrines are too degraded to render — the blinking shard IS the signal.
      if (!(envTier === 0 && t === Tl.SHRINE)) stampPat(cx * 8, cy * 8, pat);
      const ci = cy * SCR_TW + cx;
      // Burning trees flicker red/yellow — the one tile whose attribute moves.
      inkA[ci] = t === Tl.BURN && Math.floor(g.time * 9 + tx + ty) % 2 ? 14 : TILE_ATTR[t][0];
      papA[ci] = TILE_ATTR[t][1];
    }
  }

  // Shards (world objects: env tier look). At T0 there's no colour to signal
  // with, so they BLINK inside a pulsing diamond burst — the monochrome era's
  // way of saying "look here".
  const spat = shardPat(envTier);
  const blinkOff = envTier === 0 && Math.floor(g.time * 3) % 2 === 1;
  for (const s of g.shards) {
    if (blinkOff) break;
    const sx = Math.round(s.x) - 4 - camX, sy = Math.round(s.y) - 4 - camY;
    if (sx < -12 || sy < -12 || sx > SCR_W + 4 || sy > SCR_H + 4) continue;
    stampPat(sx, sy, spat);
    if (envTier === 0) stampMask16(sx - 4, sy - 4, BURST);
    if (envTier >= 1) overrideInk(sx, sy, 8, 8, SHARD_INK);
  }

  // Berry bushes in fruit: dots overlay, cell ink flips to red.
  g.world.berrySpots.forEach((b, i) => {
    if (g.berryCd[i] > 0) return;
    const bx = b.x * 8 - camX, by = b.y * 8 - camY;
    if (bx < -8 || by < -8 || bx > SCR_W || by > SCR_H) return;
    stampPat(bx, by, BERRY_DOTS);
    if (envTier >= 1) overrideInk(bx, by, 8, 8, 10);
  });

  // Wand-swap stations: pedestal glyph shows the wand you'd swap TO.
  for (const [st, owner] of [[{x: g.world.pStationX, y: g.world.pStationY}, g.player], [{x: g.world.rStationX, y: g.world.rStationY}, g.rival]] as const) {
    const sx = Math.round(st.x) - 4 - camX, sy = Math.round(st.y) - 4 - camY;
    if (sx < -12 || sy < -12 || sx > SCR_W || sy > SCR_H) continue;
    const icePickup = owner.wand === 'fire';
    stampPat(sx, sy + 3, PATTERNS[Tl.SHRINE]);
    stampPat(sx, sy - 5, icePickup ? WAND_ICE : WAND_FIRE);
    if (envTier >= 1) overrideInk(sx, sy - 5, 8, 8, icePickup ? 13 : 10);
  }

  // Low-tier bolts join the bitmap; high-tier bolts drawn after colorize.
  for (const b of g.bolts) {
    if (b.tier > 2) continue;
    const bx = Math.round(b.x) - 4 - camX, by = Math.round(b.y) - 4 - camY;
    if (bx < -8 || by < -8 || bx > SCR_W || by > SCR_H) continue;
    stampPat(bx, by, BOLT_PATS[Math.floor(g.time * 14) % 2]);
    if (envTier >= 1) overrideInk(bx, by, 8, 8, b.kind === 'ice' ? 13 : BOLT_INK);
  }

  // Low-tier avatars into the bitmap (T1: attribute clash; T0: mono glyph)
  const overdraw: { e: Ent; sx: number; sy: number }[] = [];
  const direct: { e: Ent; sx: number; sy: number }[] = [];
  for (const e of [g.player, g.rival]) {
    const sx = quantPos(e.x - 8, e.tier) - camX;
    const sy = quantPos(e.y - AVA_YOFF, e.tier) - camY;
    if (sx < -16 || sy < -16 || sx > SCR_W || sy > SCR_H) continue;
    if (invisible(g, e)) continue;
    // floor, not round: rounding up can draw the boot soles (sy+15) a pixel
    // past the collision box's bottom edge and into a solid tile below.
    if (e.tier >= 3) { direct.push({ e, sx: Math.round(e.x) - 8, sy: Math.floor(e.y) - AVA_YOFF }); continue; }
    if (e.tier === 2) { overdraw.push({ e, sx, sy: sy - entBob(e) }); continue; }
    stampMask16(sx, sy, wizMask(e.facing, e.tier === 0 ? 0 : entFrame(e)));
    if (envTier >= 1) {
      if (frozen(e)) {
        overrideInk(sx, sy, 16, 16, 13);   // solid ice-cyan
      } else if (e.tier === 0) {
        overrideInk(sx, sy, 16, 16, 7);
      } else {
        // Two-colour Spectrum sprite: body cells first, head cells win the overlap.
        const [headInk, bodyInk] = e.rival ? RIVAL_INKS : PLAYER_INKS;
        overrideInk(sx, sy + 8, 16, 8, bodyInk);
        overrideInk(sx, sy, 16, 8, headInk);
      }
    }
  }

  // Colorize
  if (!img) {
    img = c.createImageData(SCR_W, SCR_H);
    px32 = new Uint32Array(img.data.buffer);
  }
  const p32 = px32!;
  if (envTier === 0) {
    // Downsample to chunky 4x4 blocks: 64x44 effective monochrome.
    for (let byi = 0; byi < SCR_H / 4; byi++) {
      for (let bxi = 0; bxi < SCR_W / 4; bxi++) {
        let n = 0;
        for (let y = 0; y < 4; y++) {
          const row = (byi * 4 + y) * SCR_W + bxi * 4;
          for (let x = 0; x < 4; x++) if (bmp[row + x]) n++;
        }
        // Threshold, not any-bit: sparse grass texture vanishes, solid shapes stay.
        const col = n >= 4 ? WHITE_ABGR : BLACK_ABGR;
        for (let y = 0; y < 4; y++) {
          const row = (byi * 4 + y) * SCR_W + bxi * 4;
          for (let x = 0; x < 4; x++) p32[row + x] = col;
        }
      }
    }
  } else {
    for (let y = 0; y < SCR_H; y++) {
      const cellRow = (y >> 3) * SCR_TW;
      const row = y * SCR_W;
      for (let x = 0; x < SCR_W; x++) {
        const ci = cellRow + (x >> 3);
        p32[row + x] = SPEC_ABGR[bmp[row + x] ? inkA[ci] : papA[ci]];
      }
    }
  }
  c.putImageData(img, 0, 0);

  // T2 avatars: sprite hardware escape from the grid — own colours, no clash.
  for (const o of overdraw) {
    const [headInk, bodyInk] = o.e.rival ? RIVAL_INKS : PLAYER_INKS;
    drawMaskPixels(c, wizMask(o.e.facing, entFrame(o.e)), o.sx, o.sy,
      r => frozen(o.e) ? SPECTRUM[13] : SPECTRUM[r < 8 ? headInk : bodyInk]);
    if (o.e.channel > 0) drawChannelBar(c, o.e, o.sx, o.sy, SPECTRUM[headInk]);
  }
  // High-tier avatars: full colour intruders in your 8-bit world.
  for (const d of direct) drawAvatarDirect(c, d.e, d.sx - camX, d.sy - camY);
  // Low-tier avatars' channel bars
  for (const e of [g.player, g.rival]) {
    if (e.tier <= 1 && e.channel > 0 && !invisible(g, e)) {
      drawChannelBar(c, e, quantPos(e.x - 8, e.tier) - camX, quantPos(e.y - AVA_YOFF, e.tier) - camY,
        envTier === 0 ? '#ffffff' : SPECTRUM[15]);
    }
  }

  // High-tier bolts
  for (const b of g.bolts) {
    if (b.tier <= 2) continue;
    drawBoltDirect(c, g, b.x - camX, b.y - camY, b.tier, b.kind === 'ice');
  }

  drawFx(c, g, envTier, camX, camY);
}

// ---------- direct pipeline (env tier 3-5) ----------

function drawTileDirect(
  c: CanvasRenderingContext2D, th: Theme, t: number, x: number, y: number,
  tier: number, time: number, wtx: number, wty: number,
): void {
  c.fillStyle = th.grass;
  c.fillRect(x, y, 8, 8);
  if ((wtx * 7 + wty * 13) % 5 === 0) {
    c.fillStyle = th.grass2;
    c.fillRect(x + ((wtx * 3) % 6), y + ((wty * 5) % 6), 2, 1);
  }
  switch (t) {
    case Tl.PATH:
      c.fillStyle = th.path; c.fillRect(x, y, 8, 8);
      c.fillStyle = th.path2; c.fillRect(x + ((wtx * 5 + wty) % 6), y + ((wty * 3 + wtx) % 6), 1, 1);
      break;
    case Tl.TREE: {
      const sway = tier >= 5 ? Math.sin(time * 1.5 + wtx * 0.9) * 0.7 : 0;
      c.fillStyle = th.trunk; c.fillRect(x + 3, y + 5, 2, 3);
      c.fillStyle = th.tree1;
      c.beginPath(); c.arc(x + 4 + sway, y + 3, 3.6, 0, Math.PI * 2); c.fill();
      c.fillStyle = th.tree2;
      c.beginPath(); c.arc(x + 3 + sway, y + 2, 2.2, 0, Math.PI * 2); c.fill();
      if (tier >= 4) {
        c.fillStyle = th.tree3;
        c.beginPath(); c.arc(x + 2.6 + sway, y + 1.6, 1.1, 0, Math.PI * 2); c.fill();
      }
      break;
    }
    case Tl.WATER: {
      c.fillStyle = th.water; c.fillRect(x, y, 8, 8);
      const ph = tier >= 4 ? Math.floor(time * 3 + wtx) % 3 : (wtx + wty) % 3;
      c.fillStyle = th.water2;
      c.fillRect(x + ph, y + 2, 4, 1);
      c.fillRect(x + 3 - ph, y + 6, 3, 1);
      if (tier >= 5) { c.fillStyle = th.water3; c.fillRect(x + ph * 2, y + 4, 2, 1); }
      break;
    }
    case Tl.REED: {
      c.fillStyle = th.reed;
      const sw = tier >= 5 ? Math.round(Math.sin(time * 2 + wtx)) : 0;
      c.fillRect(x + 1 + sw, y + 2, 1, 5);
      c.fillRect(x + 4, y + 1, 1, 6);
      c.fillRect(x + 6 + sw, y + 3, 1, 4);
      break;
    }
    case Tl.WALL:
    case Tl.HUT: {
      const base = t === Tl.WALL ? th.wall : th.hut;
      const dark = t === Tl.WALL ? th.wallDark : th.hutDark;
      c.fillStyle = base; c.fillRect(x, y, 8, 8);
      c.fillStyle = dark;
      c.fillRect(x, y + 3, 8, 1); c.fillRect(x, y + 7, 8, 1);
      c.fillRect(x + (wty % 2 ? 2 : 5), y, 1, 3);
      c.fillRect(x + (wty % 2 ? 6 : 1), y + 4, 1, 3);
      if (tier >= 4) { c.fillStyle = 'rgba(255,255,255,0.14)'; c.fillRect(x, y, 8, 1); }
      break;
    }
    case Tl.ROCK:
      c.fillStyle = th.rock;
      c.beginPath(); c.ellipse(x + 4, y + 4.5, 3.4, 2.6, 0, 0, Math.PI * 2); c.fill();
      c.fillStyle = th.rockHi; c.fillRect(x + 2, y + 3, 2, 1);
      break;
    case Tl.CLEFT: {
      // A frost-split boulder: its whole kin's silhouette, fissured through.
      c.fillStyle = th.rock;
      c.beginPath(); c.ellipse(x + 4, y + 4.5, 3.4, 2.6, 0, 0, Math.PI * 2); c.fill();
      c.fillStyle = th.rockHi; c.fillRect(x + 2, y + 3, 2, 1);
      c.fillStyle = tier === 3 ? C64.black : '#14161e';
      c.fillRect(x + 4, y + 2, 1, 2);
      c.fillRect(x + 3, y + 4, 1, 2);
      c.fillRect(x + 4, y + 6, 1, 1);
      break;
    }
    case Tl.STONE:
      if (tier >= 4) {
        c.fillStyle = 'rgba(0,0,0,0.25)';
        c.beginPath(); c.ellipse(x + 4, y + 7.5, 3.4, 1.2, 0, 0, Math.PI * 2); c.fill();
      }
      c.fillStyle = th.stone; c.fillRect(x + 2, y, 4, 8);
      c.fillStyle = th.stoneHi; c.fillRect(x + 2, y, 1, 8);
      break;
    case Tl.ALTAR: {
      c.fillStyle = th.altarPad; c.fillRect(x, y, 8, 8);
      const a = tier >= 5 ? 0.55 + Math.sin(time * 3) * 0.35 : 0.7;
      c.globalAlpha = a;
      c.strokeStyle = th.altarGlow;
      c.strokeRect(x + 1.5, y + 1.5, 5, 5);
      c.globalAlpha = 1;
      break;
    }
    case Tl.SHRINE:
      c.fillStyle = th.stone; c.fillRect(x + 2, y + 3, 4, 4);
      c.fillStyle = th.shrineGlow; c.fillRect(x + 3, y + 1, 2, 2);
      break;
    case Tl.WELL:
      c.fillStyle = th.stone;
      c.beginPath(); c.arc(x + 4, y + 4, 3.6, 0, Math.PI * 2); c.fill();
      c.fillStyle = tier === 3 ? C64.black : '#10141c';
      c.beginPath(); c.arc(x + 4, y + 4, 1.8, 0, Math.PI * 2); c.fill();
      break;
    case Tl.BERRY:
      c.fillStyle = th.tree2;
      c.beginPath(); c.arc(x + 4, y + 4.5, 3, 0, Math.PI * 2); c.fill();
      c.fillStyle = th.tree3;
      c.beginPath(); c.arc(x + 3, y + 3.5, 1.6, 0, Math.PI * 2); c.fill();
      break;
    case Tl.DIRT:
      c.fillStyle = tier >= 5 ? '#66522f' : tier >= 4 ? '#5f4c31' : C64.orange;
      c.fillRect(x, y, 8, 8);
      if ((wtx * 11 + wty * 7) % 4 === 0) {
        c.fillStyle = 'rgba(0,0,0,0.2)';
        c.fillRect(x + ((wtx * 3) % 6), y + ((wty * 5) % 6), 2, 1);
      }
      break;
    case Tl.PBASE:
    case Tl.RBASE:
      c.strokeStyle = t === Tl.PBASE ? th.altarGlow : tier === 3 ? C64.lightRed : '#f06078';
      c.globalAlpha = 0.8;
      c.beginPath(); c.arc(x + 4, y + 4, 3, 0, Math.PI * 2); c.stroke();
      c.globalAlpha = 1;
      break;
    case Tl.PUSH: {
      // The pushstone: a faceted boulder in a colour no other stone wears.
      if (tier >= 4) {
        c.fillStyle = 'rgba(0,0,0,0.25)';
        c.beginPath(); c.ellipse(x + 4, y + 7, 3.4, 1.1, 0, 0, Math.PI * 2); c.fill();
      }
      c.fillStyle = tier === 3 ? C64.cyan : '#3e9a94';
      c.beginPath(); c.ellipse(x + 4, y + 4, 3.6, 3.2, 0, 0, Math.PI * 2); c.fill();
      c.fillStyle = tier === 3 ? C64.white : '#8fe0d8';
      c.fillRect(x + 2, y + 2, 2, 1);
      c.fillStyle = tier === 3 ? C64.blue : '#1e5a58';
      c.fillRect(x + 3, y + 5, 3, 1);   // the score-line across the facet
      break;
    }
    case Tl.STUMP: {
      // Burnt stump: a charred stub with jagged spikes over a dusting of ash.
      c.fillStyle = tier === 3 ? C64.grey : '#6e6862';
      c.fillRect(x + 2, y + 6, 5, 1);
      c.fillStyle = tier === 3 ? C64.black : '#1c1512';
      c.fillRect(x + 3, y + 3, 3, 4);
      c.fillRect(x + 2, y + 4, 1, 3);
      c.fillRect(x + 3, y + 2, 1, 1);
      c.fillRect(x + 5, y + 1, 1, 2);
      break;
    }
    case Tl.CRACK: {
      // A split menhir: duller than its whole kin, a fissure zigzagging down.
      if (tier >= 4) {
        c.fillStyle = 'rgba(0,0,0,0.25)';
        c.beginPath(); c.ellipse(x + 4, y + 7.5, 3.4, 1.2, 0, 0, Math.PI * 2); c.fill();
      }
      c.fillStyle = th.rock; c.fillRect(x + 2, y + 1, 4, 7);
      c.fillStyle = th.rockHi; c.fillRect(x + 2, y + 1, 1, 7);
      c.fillStyle = tier === 3 ? C64.black : '#14161e';
      c.fillRect(x + 4, y + 1, 1, 2);
      c.fillRect(x + 3, y + 3, 1, 2);
      c.fillRect(x + 4, y + 5, 1, 3);
      break;
    }
    case Tl.BURN: {
      // Tree ablaze: canopy charring to brown while flames lick through.
      c.fillStyle = th.trunk; c.fillRect(x + 3, y + 5, 2, 3);
      c.fillStyle = tier === 3 ? C64.brown : '#33240f';
      c.beginPath(); c.arc(x + 4, y + 3, 3.4, 0, Math.PI * 2); c.fill();
      const ph = Math.floor(time * 10 + wtx * 3 + wty) % 2;
      c.fillStyle = tier === 3 ? C64.lightRed : '#ff5a28';
      c.fillRect(x + 2, y + (ph ? 1 : 2), 2, 3);
      c.fillRect(x + 5, y + (ph ? 3 : 2), 2, 2);
      c.fillStyle = tier === 3 ? C64.yellow : '#ffd84a';
      c.fillRect(x + 3 + ph, y + ph, 2, 2);
      break;
    }
    case Tl.AXE: {
      // A sound stump with an axe sunk in it: steel head, haft up to the right.
      c.fillStyle = tier === 3 ? C64.orange : '#7a5230';
      c.fillRect(x + 2, y + 4, 4, 4);
      c.fillStyle = tier === 3 ? C64.yellow : '#c8a060';
      c.fillRect(x + 2, y + 4, 4, 1);
      c.fillStyle = tier === 3 ? C64.brown : '#5a3a1c';
      c.fillRect(x + 5, y + 1, 1, 1); c.fillRect(x + 6, y, 1, 1); c.fillRect(x + 4, y + 2, 1, 1);
      c.fillStyle = tier === 3 ? C64.white : '#e6ecf4';
      c.fillRect(x + 2, y + 2, 2, 2);
      c.fillStyle = tier === 3 ? C64.lightGrey : '#9aa4b4';
      c.fillRect(x + 1, y + 3, 1, 1); c.fillRect(x + 3, y + 3, 1, 1);
      break;
    }
    case Tl.LOG:
    case Tl.RAFT: {
      if (t === Tl.RAFT) {
        c.fillStyle = th.water; c.fillRect(x, y, 8, 8);
        const ph = tier >= 4 ? Math.floor(time * 3 + wtx) % 3 : (wtx + wty) % 3;
        c.fillStyle = th.water2;
        c.fillRect(x + ph, y + 1, 4, 1); c.fillRect(x + 3 - ph, y + 7, 3, 1);
      } else if (tier >= 4) {
        c.fillStyle = 'rgba(0,0,0,0.25)';
        c.beginPath(); c.ellipse(x + 4, y + 6.5, 3.8, 1.2, 0, 0, Math.PI * 2); c.fill();
      }
      // A trunk on its side: bark, a lit upper edge, pale rings at the cut end.
      const bob = t === Tl.RAFT && tier >= 4 ? Math.round(Math.sin(time * 2 + wtx + wty)) * 0.5 : 0;
      c.fillStyle = tier === 3 ? C64.orange : '#7a5230';
      c.fillRect(x, y + 2.5 + bob, 8, 3.5);
      c.fillStyle = tier === 3 ? C64.lightRed : '#a87848';
      c.fillRect(x, y + 2.5 + bob, 7, 1);
      c.fillStyle = tier === 3 ? C64.brown : '#4a2e16';
      c.fillRect(x + 2, y + 4.5 + bob, 2, 0.5); c.fillRect(x + 5, y + 3.5 + bob, 1, 0.5);
      c.fillStyle = tier === 3 ? C64.yellow : '#d8b880';
      c.fillRect(x + 7, y + 2.5 + bob, 1, 3.5);
      break;
    }
    case Tl.ICE: {
      c.fillStyle = tier === 3 ? C64.white : '#d8ecfa'; c.fillRect(x, y, 8, 8);
      c.fillStyle = tier === 3 ? C64.cyan : '#8cc0e8';
      c.fillRect(x + ((wtx * 3) % 5), y + 2, 3, 1);
      c.fillRect(x + ((wty * 5) % 4) + 2, y + 5, 2, 1);
      break;
    }
    case Tl.RUIN: {
      // Broken masonry: irregular courses with missing chunks.
      c.fillStyle = th.wallDark;
      if ((wtx + wty * 3) % 3 !== 0) c.fillRect(x, y + 1, 7, 3);
      if ((wtx * 5 + wty) % 4 !== 0) c.fillRect(x + 1, y + 5, 6, 2);
      c.fillStyle = th.wall;
      c.fillRect(x + ((wtx * 3) % 3), y + 1, 3, 2);
      if ((wtx + wty) % 2 === 0) c.fillRect(x + 4, y + 5, 3, 1);
      if (tier >= 4) { c.fillStyle = 'rgba(0,0,0,0.25)'; c.fillRect(x, y + 7, 8, 1); }
      break;
    }
  }
}

function drawShardDirect(c: CanvasRenderingContext2D, th: Theme, x: number, y: number, tier: number, time: number): void {
  const bob = Math.sin(time * 3 + x * 0.1) * 1.4;
  const sy = y + bob;
  if (tier <= 4) {
    // 3.5" floppy
    c.fillStyle = tier === 3 ? C64.blue : '#20266a'; c.fillRect(x - 4, sy - 4, 8, 8);
    c.fillStyle = tier === 3 ? C64.lightGrey : '#b8bcd0'; c.fillRect(x - 1, sy - 4, 4, 3);   // shutter
    c.fillStyle = tier === 3 ? C64.white : '#e8e8f0'; c.fillRect(x - 3, sy, 6, 3);           // label
  } else {
    // CD
    c.fillStyle = '#d4d8e8';
    c.beginPath(); c.arc(x, sy, 4, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#8ce0f0'; c.fillRect(x - 3, sy - 2, 2, 1);
    c.fillStyle = '#f0b0e0'; c.fillRect(x + 1, sy + 1, 2, 1);
    c.fillStyle = '#10141c';
    c.beginPath(); c.arc(x, sy, 1.2, 0, Math.PI * 2); c.fill();
  }
  c.globalAlpha = 0.45 + Math.sin(time * 4) * 0.2;
  c.fillStyle = th.shrineGlow;
  c.fillRect(x - 1, sy - 6, 2, 1);
  c.globalAlpha = 1;
}

function drawBoltDirect(
  c: CanvasRenderingContext2D, g: Game, x: number, y: number, tier: number, ice: boolean,
): void {
  c.fillStyle = ice
    ? (tier === 3 ? C64.cyan : '#9ce8ff')
    : tier >= 5 ? '#ffd24a' : tier === 3 ? C64.yellow : '#ffe860';
  c.beginPath(); c.arc(x, y, 2.4, 0, Math.PI * 2); c.fill();
  c.fillStyle = '#ffffff';
  c.fillRect(x - 1, y - 1, 2, 2);
  if (tier >= 4) {
    c.globalAlpha = 0.4;
    c.fillStyle = ice ? '#58b8e0' : '#f0a840';
    c.fillRect(x - 4 + Math.sin(g.time * 30) * 2, y - 1, 3, 2);
    c.globalAlpha = 1;
  }
}

function directRender(c: CanvasRenderingContext2D, g: Game, envTier: number): void {
  const th = THEME[envTier];
  const w = g.world;
  const camX = g.camX, camY = g.camY;
  const tx0 = Math.floor(camX / TILE), ty0 = Math.floor(camY / TILE);
  const xoff = -(camX - tx0 * TILE), yoff = -(camY - ty0 * TILE);

  for (let cy = 0; cy <= SCR_TH; cy++) {
    for (let cx = 0; cx <= SCR_TW; cx++) {
      const tx = tx0 + cx, ty = ty0 + cy;
      drawTileDirect(c, th, tileAt(w, tx, ty), Math.round(cx * TILE + xoff), Math.round(cy * TILE + yoff), envTier, g.time, tx, ty);
    }
  }

  for (const s of g.shards) {
    const sx = s.x - camX, sy = s.y - camY;
    if (sx < -10 || sy < -10 || sx > SCR_W + 10 || sy > SCR_H + 10) continue;
    drawShardDirect(c, th, sx, sy, envTier, g.time);
  }

  // Berries in fruit
  g.world.berrySpots.forEach((b, i) => {
    if (g.berryCd[i] > 0) return;
    const bx = b.x * TILE - camX, by = b.y * TILE - camY;
    if (bx < -8 || by < -8 || bx > SCR_W || by > SCR_H) return;
    c.fillStyle = envTier === 3 ? C64.lightRed : '#e03040';
    c.fillRect(bx + 2, by + 2, 2, 2);
    c.fillRect(bx + 5, by + 3, 2, 2);
    c.fillRect(bx + 3, by + 5, 2, 2);
    c.fillStyle = envTier === 3 ? C64.white : '#ffb0b8';
    c.fillRect(bx + 2, by + 2, 1, 1);
  });

  // Wand-swap stations
  for (const [st, owner] of [[{x: g.world.pStationX, y: g.world.pStationY}, g.player], [{x: g.world.rStationX, y: g.world.rStationY}, g.rival]] as const) {
    const sx = Math.round(st.x) - 4 - camX, sy = Math.round(st.y) - 4 - camY;
    if (sx < -14 || sy < -14 || sx > SCR_W || sy > SCR_H) continue;
    const icePickup = owner.wand === 'fire';
    c.fillStyle = th.stone;
    c.fillRect(sx + 1, sy + 4, 6, 4);
    drawPat(c, icePickup ? WAND_ICE : WAND_FIRE, sx, sy - 5,
      icePickup ? (envTier === 3 ? C64.cyan : '#8ce0ff') : (envTier === 3 ? C64.lightRed : '#ff7040'));
  }

  for (const e of [g.player, g.rival]) {
    if (invisible(g, e)) continue;
    if (e.tier <= 2) {
      const sx = quantPos(e.x - 8, e.tier) - camX;
      const sy = quantPos(e.y - AVA_YOFF, e.tier) - camY;
      if (sx > -18 && sy > -18 && sx < SCR_W + 2 && sy < SCR_H + 2) drawAvatarBlocky(c, e, sx, Math.round(sy));
    } else {
      // floor, not round: see the AVA_YOFF note — soles must stay at/inside
      // the collision box's bottom edge, never a pixel past it.
      const sx = Math.round(e.x - 8 - camX), sy = Math.floor(e.y - AVA_YOFF - camY);
      if (sx > -18 && sy > -18 && sx < SCR_W + 2 && sy < SCR_H + 2) drawAvatarDirect(c, e, sx, sy);
    }
  }

  for (const b of g.bolts) {
    const bx = b.x - camX, by = b.y - camY;
    if (bx < -6 || by < -6 || bx > SCR_W + 6 || by > SCR_H + 6) continue;
    if (b.tier <= 2) {
      c.fillStyle = Math.floor(g.time * 14) % 2 ? '#ffe000' : '#ffffff';
      const qx = Math.floor(bx / 4) * 4, qy = Math.floor(by / 4) * 4;
      c.fillRect(qx - 2, qy - 2, 5, 5);
    } else {
      drawBoltDirect(c, g, bx, by, b.tier, b.kind === 'ice');
    }
  }

  drawFx(c, g, envTier, camX, camY);

  // Drifting cloud shadows: the "lush 16-bit" ambient layer (soft-edged).
  if (envTier >= 4) {
    c.globalAlpha = envTier >= 5 ? 0.1 : 0.06;
    for (let i = 0; i < 2; i++) {
      const cxp = ((g.time * (7 + i * 4) + i * 700) % (SCR_W + 260)) - 130;
      const cyp = 40 + i * 70;
      c.drawImage(cloudSprite, cxp - 80, cyp - 80);
    }
    c.globalAlpha = 1;
  }
}

// ---------- FX ----------

function drawFx(c: CanvasRenderingContext2D, g: Game, envTier: number, camX: number, camY: number): void {
  const th = THEME[Math.max(3, envTier)];
  for (const f of g.fx) {
    const t = g.time - f.t0;
    const fx = f.x - camX, fy = f.y - camY;
    if (fx < -60 || fy < -60 || fx > SCR_W + 60 || fy > SCR_H + 60) continue;
    if (f.kind === 0) {
      for (let i = 0; i < 26; i++) {
        const a = hash(i, 1) * Math.PI * 2;
        const sp = 14 + hash(i, 2) * 30;
        c.fillStyle = envTier <= 2
          ? (i % 2 ? '#ffffff' : SPECTRUM[13])
          : (i % 3 === 0 ? th.shrineGlow : i % 3 === 1 ? '#ffffff' : th.altarGlow);
        c.fillRect(fx + Math.cos(a) * sp * t, fy + Math.sin(a) * sp * t, 2, 2);
      }
    } else if (f.kind === 3) {
      // Axe swing: a short bright crescent, gone in a sixth of a second.
      if (t < 0.16) {
        c.fillStyle = '#ffffff';
        for (let i = -3; i <= 3; i++) c.fillRect(Math.round(fx + i), Math.round(fy + (t < 0.08 ? i : -i) * 0.8 + Math.abs(i) * 0.4), 2, 1);
      }
    } else if (f.kind === 1) {
      for (let i = 0; i < 6; i++) {
        c.fillStyle = envTier <= 2 ? '#ffffff' : th.shrineGlow;
        c.fillRect(fx - 6 + i * 2.4, fy - t * (10 + i * 6), 1, 1);
      }
    } else {
      c.strokeStyle = envTier <= 2 ? '#ffffff' : th.altarGlow;
      c.globalAlpha = Math.max(0, 1 - t);
      c.beginPath(); c.arc(fx, fy, t * 46, 0, Math.PI * 2); c.stroke();
      c.globalAlpha = 1;
    }
  }
}

// ---------- HUD & messages ----------

function hudColors(envTier: number): { bg: string; fg: string; acc: string; hp: string } {
  if (envTier === 0) return { bg: '#000000', fg: '#ffffff', acc: '#ffffff', hp: '#ffffff' };
  if (envTier <= 2) return { bg: '#000000', fg: SPECTRUM[15], acc: SPECTRUM[14], hp: SPECTRUM[10] };
  const th = THEME[envTier];
  return { bg: th.hudBg, fg: th.hudFg, acc: th.hudAccent, hp: envTier === 3 ? C64.lightRed : '#f05060' };
}

function drawHUD(c: CanvasRenderingContext2D, g: Game): void {
  const envTier = g.player.tier;
  const col = hudColors(envTier);
  c.fillStyle = col.bg;
  c.fillRect(0, SCR_H, VW, CANVAS_H - SCR_H);
  const p = g.player, r = g.rival;
  drawText(c, `YOU T${p.tier} ${TIERS[p.tier].name}`, 2, SCR_H + 2, col.fg);
  drawText(c, '♥'.repeat(p.hp), 122, SCR_H + 2, col.hp);
  drawText(c, '◆'.repeat(p.shards), 140, SCR_H + 2, col.acc);
  drawPat(c, p.wand === 'axe' ? WAND_AXE : p.wand === 'ice' ? WAND_ICE : WAND_FIRE, 156, SCR_H + 1,
    p.wand === 'axe' ? (envTier === 3 ? C64.lightGrey : '#d8dce8')
      : p.wand === 'ice' ? (envTier === 3 ? C64.cyan : '#8ce0ff') : (envTier === 3 ? C64.lightRed : '#ff7040'));
  drawText(c, `KERNAGH T${r.tier} ${TIERS[r.tier].name}`, 2, SCR_H + 9, col.fg);
  drawText(c, '♥'.repeat(r.hp), 122, SCR_H + 9, col.hp);
  drawText(c, '◆'.repeat(r.shards), 140, SCR_H + 9, col.acc);
  const mins = Math.floor(g.time / 60), secs = Math.floor(g.time % 60);
  drawText(c, `${mins}:${secs < 10 ? '0' : ''}${secs}`, 236, SCR_H + 2, col.fg);

  // Minimap: 6x4 screen grid. Village green, Standing Stones cyan, keep red,
  // your current screen blinks white.
  const cur = screenOf(g.player.x, g.player.y);
  const stonesScr = screenOf(g.world.altarX, g.world.altarY);
  const mono = envTier === 0;
  const MM_X = 196, MM_Y = SCR_H + 3;
  c.fillStyle = '#000000';
  c.fillRect(MM_X - 1, MM_Y - 1, 6 * 5 + 1, 4 * 3 + 1);
  for (let sy = 0; sy < 4; sy++) {
    for (let sx = 0; sx < 6; sx++) {
      const c64 = envTier === 3;
      let cc = mono ? '#3c3c3c' : c64 ? C64.darkGrey : '#303030';
      if (sx === g.world.pSafe.x && sy === g.world.pSafe.y) cc = mono ? '#909090' : c64 ? C64.green : SPECTRUM[4];      // village
      if (sx === g.world.rSafe.x && sy === g.world.rSafe.y) cc = mono ? '#909090' : c64 ? C64.lightRed : SPECTRUM[10];  // keep
      if (sx === stonesScr.x && sy === stonesScr.y) cc = mono ? '#c0c0c0' : c64 ? C64.cyan : SPECTRUM[13];              // stones
      if (sx === cur.x && sy === cur.y && Math.floor(g.time * 4) % 2 === 0) cc = '#ffffff';
      c.fillStyle = cc;
      c.fillRect(MM_X + sx * 5, MM_Y + sy * 3, 4, 2);
    }
  }

  if (g.time < g.msgUntil && g.msg) {
    const wpx = textWidth(g.msg);
    const x = Math.floor((VW - wpx) / 2);
    c.fillStyle = 'rgba(0,0,0,0.75)';
    c.fillRect(x - 3, 2, wpx + 6, 9);
    drawText(c, g.msg, x, 4, envTier === 0 ? '#ffffff' : col.acc);
  }

  // Quit confirm: armed by ESC during play.
  if (g.time < g.escArmUntil) {
    const qt = 'ESC AGAIN - TITLE SCREEN';
    const wpx = textWidth(qt);
    const x = Math.floor((VW - wpx) / 2);
    c.fillStyle = 'rgba(0,0,0,0.85)';
    c.fillRect(x - 4, 13, wpx + 8, 10);
    drawText(c, qt, x, 15, envTier === 0 ? '#ffffff' : col.hp);
  }
}

// ---------- title & end screens ----------

function borderStripes(c: CanvasRenderingContext2D, time: number): void {
  for (let y = 0; y < CANVAS_H; y += 4) {
    const col = SPECTRUM[[2, 6, 4, 5, 1, 3][Math.floor(y / 4 + time * 24) % 6] + 8];
    c.fillStyle = col;
    c.fillRect(0, y, 6, 4);
    c.fillRect(VW - 6, y, 6, 4);
  }
}

// Simulated tape load: pilot-tone bars, then fast data stripes, in the border
// around a pale "Program: upgrade" screen.
function renderLoading(c: CanvasRenderingContext2D, g: Game, time: number): void {
  const pilot = g.loadT < 1.2;
  for (let y = 0; y < CANVAS_H; y += 2) {
    let col: string;
    if (pilot) {
      col = SPECTRUM[Math.floor(y / 6 + time * 16) % 2 ? 13 : 10]; // cyan/red pilot
    } else {
      const h = hash(Math.floor(y / 2) + Math.floor(time * 40) * 97, 5);
      col = SPECTRUM[h > 0.5 ? 9 : 14]; // blue/yellow data bursts
    }
    c.fillStyle = col;
    c.fillRect(0, y, VW, 2);
  }
  const B = 16;
  c.fillStyle = SPECTRUM[7];
  c.fillRect(B, B, VW - 2 * B, CANVAS_H - 2 * B);
  drawText(c, 'PROGRAM: UPGRADE', B + 4, B + 6, '#000000');
  if (!pilot) {
    drawText(c, 'BYTES: UPGRADE', B + 4, B + 16, '#000000');
    const w = Math.floor(((g.loadT - 1.2) / 1.8) * (VW - 2 * B - 8));
    c.fillStyle = '#000000';
    c.fillRect(B + 4, CANVAS_H - B - 12, w, 4);
  }
}

// Guide screen: alternates with the title every 6 seconds.
function renderGuide(c: CanvasRenderingContext2D, time: number): void {
  c.fillStyle = '#000000';
  c.fillRect(0, 0, VW, CANVAS_H);
  borderStripes(c, time);
  drawText(c, 'HOW TO PLAY', Math.floor((VW - textWidth('HOW TO PLAY', 2)) / 2), 14, SPECTRUM[15], 2);
  const rows: [() => void, string, string][] = [
    [() => drawPat(c, SHARD_TAPE, 40, 0, SPECTRUM[13], 2), 'GATHER 3 SHARDS', ''],
    [() => { drawPat(c, PATTERNS[Tl.STONE], 36, 0, SPECTRUM[15], 2); drawPat(c, PATTERNS[Tl.ALTAR], 46, 0, SPECTRUM[13]); },
      'CHANNEL AT THE STONE CIRCLE', 'TO UPGRADE'],
    [() => { drawPat(c, PATTERNS[Tl.BERRY], 40, 0, SPECTRUM[12], 2); drawPat(c, BERRY_DOTS, 44, 4, SPECTRUM[10]); },
      'BERRIES RESTORE ♥', ''],
    [() => { drawPat(c, WAND_FIRE, 34, 0, SPECTRUM[10], 2); drawPat(c, WAND_ICE, 50, 0, SPECTRUM[13]); },
      'SWAP WANDS AT YOUR VILLAGE', 'FIRE HARMS - ICE FREEZES'],
    [() => drawMaskPixels(c, wizMask(0, 0), 40, 0, r => SPECTRUM[r < 8 ? RIVAL_INKS[0] : RIVAL_INKS[1]]),
      'KERNAGH RACES YOU', 'DEFEAT OR AVOID HIM'],
    [() => drawPat(c, PATTERNS[Tl.WATER], 40, 0, SPECTRUM[9], 2), 'CROSS THE RIVER', 'AT THE BRIDGES'],
  ];
  let y = 34;
  for (const [icon, l1, l2] of rows) {
    c.save();
    c.translate(0, y);
    icon();
    c.restore();
    drawText(c, l1, 76, y + (l2 ? 0 : 5), SPECTRUM[15]);
    if (l2) drawText(c, l2, 76, y + 9, SPECTRUM[7]);
    y += 21;
  }
  if (Math.floor(time * 2) % 2 === 0) {
    drawText(c, 'PRESS ENTER', Math.floor((VW - textWidth('PRESS ENTER')) / 2), 170, SPECTRUM[14]);
  }
}

// Hall of Signals: the persistent hi-score table, third screen in the cycle.
function renderScoresScreen(c: CanvasRenderingContext2D, time: number): void {
  c.fillStyle = '#000000';
  c.fillRect(0, 0, VW, CANVAS_H);
  borderStripes(c, time);
  drawText(c, 'HALL OF SIGNALS', Math.floor((VW - textWidth('HALL OF SIGNALS', 2)) / 2), 14, SPECTRUM[15], 2);
  const filter = activeMapFilter();
  const fLabel = `MAP: ${filter ?? 'ALL'}`;
  drawText(c, fLabel, Math.floor((VW - textWidth(fLabel)) / 2), 30, SPECTRUM[13]);
  const scores = filteredScores();
  if (!scores.length) {
    drawText(c, 'NO SIGNALS RECORDED YET',
      Math.floor((VW - textWidth('NO SIGNALS RECORDED YET')) / 2), 80, SPECTRUM[7]);
  }
  scores.forEach((s, i) => {
    const col = i === 0 ? SPECTRUM[14] : i < 3 ? SPECTRUM[13] : SPECTRUM[15];
    const rank = `${i + 1}`.padStart(2, ' ');
    const score = `${s.score}`.padStart(5, ' ');
    drawText(c, `${rank}  ${s.name}  ${score}  ${s.map.slice(0, 6)}`, 48, 44 + i * 13, col);
  });
  drawText(c, 'M - FILTER BY MAP', Math.floor((VW - textWidth('M - FILTER BY MAP')) / 2), 156, SPECTRUM[7]);
  if (Math.floor(time * 2) % 2 === 0) {
    drawText(c, 'PRESS ENTER', Math.floor((VW - textWidth('PRESS ENTER')) / 2), 168, SPECTRUM[14]);
  }
}

// The credit year walks the tier ladder at 1 fps with cycling attributes.
const CREDIT_YEARS = ['1979', '1982', '1986', '1987', '1990', '1995', '1997', '2007'];
const CREDIT_ATTRS: [number, number][] = [[7, 0], [15, 1], [14, 2], [12, 0], [13, 3], [11, 0], [0, 5], [15, 0]];

function renderTitle(c: CanvasRenderingContext2D, g: Game, time: number): void {
  c.fillStyle = '#000000';
  c.fillRect(0, 0, VW, CANVAS_H);
  borderStripes(c, time);
  if (g.seedEntry !== null) {
    drawText(c, 'UPGRADE', Math.floor((VW - textWidth('UPGRADE', 4)) / 2), 30, SPECTRUM[15], 4);
    drawText(c, 'SEEDED CHAOS - ENTER A SEED:',
      Math.floor((VW - textWidth('SEEDED CHAOS - ENTER A SEED:')) / 2), 84, SPECTRUM[13]);
    const shown = g.seedEntry + (Math.floor(time * 3) % 2 === 0 && g.seedEntry.length < 6 ? '_' : '');
    drawText(c, shown || '_', Math.floor((VW - textWidth(shown || '_', 2)) / 2), 100, SPECTRUM[14], 2);
    drawText(c, 'DIGITS THEN ENTER - ESC CANCELS',
      Math.floor((VW - textWidth('DIGITS THEN ENTER - ESC CANCELS')) / 2), 124, SPECTRUM[7]);
    if (g.difficulty === 'hard') {
      drawText(c, 'HARD MODE ARMED',
        Math.floor((VW - textWidth('HARD MODE ARMED')) / 2), 140, SPECTRUM[10]);
    }
    return;
  }
  drawText(c, 'UPGRADE', Math.floor((VW - textWidth('UPGRADE', 4)) / 2), 30, SPECTRUM[15], 4);
  const lines: [string, string][] = [
    ['ARROWS MOVE - SPACE FIRE', SPECTRUM[15]],
    ['FIRST TO THE FINAL UPGRADE WINS', SPECTRUM[14]],
  ];
  lines.forEach(([s, colr], i) => {
    drawText(c, s, Math.floor((VW - textWidth(s)) / 2), 80 + i * 12, colr);
  });
  if (time < (g.cheatMsgUntil ?? 0)) {
    drawText(c, 'ALL SIGNALS UNLOCKED',
      Math.floor((VW - textWidth('ALL SIGNALS UNLOCKED')) / 2), 106, SPECTRUM[Math.floor(time * 6) % 2 ? 13 : 14]);
  }
  if (Math.floor(time * 2) % 2 === 0) {
    drawText(c, 'PRESS ENTER', Math.floor((VW - textWidth('PRESS ENTER', 2)) / 2), 118, SPECTRUM[14], 2);
  }
  let crtUnlocked = false;
  try { crtUnlocked = localStorage.getItem('upgrade-crt-unlocked') === '1'; } catch { /* private mode */ }
  const chaosLine = 'C FOR CHAOS MODE' + (crtUnlocked ? ' - D FOR CRT' : '');
  drawText(c, chaosLine, Math.floor((VW - textWidth(chaosLine)) / 2), 134, SPECTRUM[11]);
  let hardUnlocked = false;
  try { hardUnlocked = localStorage.getItem('upgrade-hard-unlocked') === '1'; } catch { /* private mode */ }
  if (hardUnlocked) {
    const armed = g.difficulty === 'hard';
    const line = armed
      ? 'HARD MODE ARMED - H FOR EASY - S FOR SEEDED CHAOS'
      : 'H FOR HARD - S FOR SEEDED CHAOS';
    drawText(c, line, Math.floor((VW - textWidth(line)) / 2), 143,
      SPECTRUM[armed && Math.floor(time * 2) % 2 ? 15 : 10]);
  }
  const step = Math.floor(time) % sxYears(CREDIT_YEARS.length);
  const credit = `JON FABLETON (C) ${CREDIT_YEARS[step]}`;
  const [ink, paper] = CREDIT_ATTRS[step];
  const cw = textWidth(credit);
  const cx = Math.floor((VW - cw) / 2);
  c.fillStyle = SPECTRUM[paper];
  c.fillRect(cx - 4, 152, cw + 8, 11);
  drawText(c, credit, cx, 155, SPECTRUM[ink]);
}

// End-screen prompts: score, hi-score initials entry, and the easy-mode loop
// offer (face the true Kernagh, or rest on your laurels).
function drawEndOptions(
  c: CanvasRenderingContext2D, g: Game, time: number, acc: string, fg: string, y: number,
): void {
  const sc = `SCORE ${g.score}` + (g.chaosSeed != null ? ` - SEED ${g.chaosSeed}` : '');
  drawText(c, sc, Math.floor((VW - textWidth(sc)) / 2), y - 12, acc);
  if (g.entryActive) {
    drawText(c, 'A NEW SIGNAL FOR THE HALL - YOUR NAME:',
      Math.floor((VW - textWidth('A NEW SIGNAL FOR THE HALL - YOUR NAME:')) / 2), y + 4, fg);
    const shown = (g.entryName + (Math.floor(time * 3) % 2 === 0 && g.entryName.length < 3 ? '_' : ''))
      .padEnd(3, ' ');
    drawText(c, shown.split('').join(' '), Math.floor((VW - textWidth('A A A', 2)) / 2), y + 16, acc, 2);
    drawText(c, 'A-Z THEN ENTER - ESC SKIPS', Math.floor((VW - textWidth('A-Z THEN ENTER - ESC SKIPS')) / 2), y + 32, fg);
    return;
  }
  if (g.mode === 'win' && g.difficulty === 'easy') {
    drawText(c, 'BUT THAT WAS EASY MODE...',
      Math.floor((VW - textWidth('BUT THAT WAS EASY MODE...')) / 2), y, fg);
    if (Math.floor(time * 2) % 2 === 0) {
      drawText(c, 'ENTER - FACE THE TRUE KERNAGH',
        Math.floor((VW - textWidth('ENTER - FACE THE TRUE KERNAGH')) / 2), y + 14, acc);
    }
    drawText(c, 'SPACE - REST ON YOUR LAURELS',
      Math.floor((VW - textWidth('SPACE - REST ON YOUR LAURELS')) / 2), y + 26, fg);
    drawText(c, 'ESC - TITLE SCREEN',
      Math.floor((VW - textWidth('ESC - TITLE SCREEN')) / 2), y + 38, fg);
  } else if (g.mode === 'win' && g.difficulty === 'hard') {
    // The hard-mode reward: full transcendence earns the epigraph, a partial
    // (elimination) win just the unlock line. Either way the flag is set.
    let yy = y;
    if (g.winWhy === 'transcend') {
      drawText(c, 'YOU HAVE ASCENDED IN HARD MODE',
        Math.floor((VW - textWidth('YOU HAVE ASCENDED IN HARD MODE')) / 2), yy, fg);
      yy += 10;
      drawText(c, 'THE ONLY WAY UP IS BACK DOWN',
        Math.floor((VW - textWidth('THE ONLY WAY UP IS BACK DOWN')) / 2), yy, fg);
      yy += 10;
    }
    drawText(c, '(CRT MODE UNLOCKED - PRESS D)',
      Math.floor((VW - textWidth('(CRT MODE UNLOCKED - PRESS D)')) / 2), yy, acc);
    yy += 12;
    if (Math.floor(time * 2) % 2 === 0) {
      drawText(c, 'ENTER TO PLAY AGAIN',
        Math.floor((VW - textWidth('ENTER TO PLAY AGAIN')) / 2), yy, acc);
    }
    yy += 12;
    drawText(c, 'ESC - TITLE SCREEN',
      Math.floor((VW - textWidth('ESC - TITLE SCREEN')) / 2), yy, fg);
  } else {
    if (Math.floor(time * 2) % 2 === 0) {
      drawText(c, 'ENTER TO PLAY AGAIN', Math.floor((VW - textWidth('ENTER TO PLAY AGAIN')) / 2), y + 8, acc);
    }
    drawText(c, 'ESC - TITLE SCREEN',
      Math.floor((VW - textWidth('ESC - TITLE SCREEN')) / 2), y + 20, fg);
  }
}

// The Void: the screen for the player who walked out of the world. No score,
// no fireworks, no colour — the game has nothing left to show them.
function renderVoid(c: CanvasRenderingContext2D, time: number): void {
  c.fillStyle = '#000000';
  c.fillRect(0, 0, VW, CANVAS_H);
  const dim = '#5a5a5a', dimmer = '#333333';
  drawText(c, 'YOU FOUND THE VOID', Math.floor((VW - textWidth('YOU FOUND THE VOID', 2)) / 2), 56, dim, 2);
  const lines = ['NOTHING.', 'NOTHING TO SEE. NOTHING TO DO.', 'THE CONFLICT IS OVER...'];
  lines.forEach((s, i) => {
    drawText(c, s, Math.floor((VW - textWidth(s)) / 2), 88 + i * 14, dimmer);
  });
  // The one concession: a way back, barely visible, blinking slowly.
  if (Math.floor(time) % 3 === 0) {
    drawText(c, 'ESC', Math.floor((VW - textWidth('ESC')) / 2), 158, dimmer);
  }
}

function renderEnd(c: CanvasRenderingContext2D, g: Game, win: boolean, time: number): void {
  if (sxEndScreen(c, g, time, VW)) {
    const mins = Math.floor(g.endTime / 60), secs = Math.floor(g.endTime % 60);
    const t = `TIME ${mins}:${secs < 10 ? '0' : ''}${secs}`;
    drawText(c, t, Math.floor((VW - textWidth(t)) / 2), 104, '#4e6e70');
    drawEndOptions(c, g, time, '#8fb8b4', '#4e6e70', 126);
    return;
  }
  if (win && g.winWhy === 'elimination') {
    // Partial victory: Kernagh is gone, but the screen only celebrates at the
    // fidelity you actually reached.
    const t = g.winTier;
    const fg = t === 0 ? '#ffffff' : t <= 2 ? SPECTRUM[15] : THEME[t].hudFg;
    const acc = t === 0 ? '#ffffff' : t <= 2 ? SPECTRUM[14] : THEME[t].hudAccent;
    c.fillStyle = t >= 3 ? THEME[t].hudBg : '#000000';
    c.fillRect(0, 0, VW, CANVAS_H);
    if (t <= 2) {
      for (let i = 0; i < 12; i++) {
        if (hash(i, 6) > 0.4) {
          c.fillStyle = t === 0 ? '#ffffff' : SPECTRUM[8 + Math.floor(hash(i, 7) * 7)];
          c.fillRect(Math.floor(hash(i, 1) * 62) * 4, Math.floor(hash(i, 2) * 46) * 4, 4, 4);
        }
      }
    }
    drawText(c, 'KERNAGH IS NO MORE', Math.floor((VW - textWidth('KERNAGH IS NO MORE', 2)) / 2), 38, fg, 2);
    drawText(c, 'A PARTIAL VICTORY - THE VALLEY FALLS SILENT',
      Math.floor((VW - textWidth('A PARTIAL VICTORY - THE VALLEY FALLS SILENT')) / 2), 64, acc);
    const at = `YOU REMAIN AT T${t} ${TIERS[t].name}`;
    drawText(c, at, Math.floor((VW - textWidth(at)) / 2), 78, fg);
    const mins = Math.floor(g.endTime / 60), secs = Math.floor(g.endTime % 60);
    drawText(c, `TIME ${mins}:${secs < 10 ? '0' : ''}${secs}`,
      Math.floor((VW - textWidth('TIME 0:00')) / 2), 100, fg);
    drawEndOptions(c, g, time, acc, fg, 122);
    return;
  }
  if (win && g.winWhy === 'circle') {
    c.fillStyle = '#000000';
    c.fillRect(0, 0, VW, CANVAS_H);
    for (let i = 0; i < 48; i++) {
      const a = i / 48 * Math.PI * 2 + time * 0.25;
      if (Math.floor(i + time * 6) % 3) c.fillStyle = '#ffffff'; else continue;
      c.fillRect(Math.floor((126 + Math.cos(a) * 120) / 4) * 4, Math.floor((94 + Math.sin(a) * 90) / 4) * 4, 4, 4);
    }
    drawText(c, 'FULL CIRCLE', Math.floor((VW - textWidth('FULL CIRCLE', 3)) / 2), 36, '#ffffff', 3);
    for (const [i, ln] of ['THE ONLY WAY UP WAS BACK DOWN', 'EVERY YEAR AT ONCE - 1979 FOR EVER'].entries()) {
      drawText(c, ln, Math.floor((VW - textWidth(ln)) / 2), 64 + i * 12, '#ffffff');
    }
  } else if (win) {
    const th = THEME[WIN_TIER];
    const bg = c.createLinearGradient(0, 0, 0, CANVAS_H);
    bg.addColorStop(0, '#0a1030'); bg.addColorStop(0.6, '#241848'); bg.addColorStop(1, '#402050');
    c.fillStyle = bg;
    c.fillRect(0, 0, VW, CANVAS_H);
    const halo = c.createRadialGradient(VW / 2, 46, 4, VW / 2, 46, 150);
    halo.addColorStop(0, 'rgba(120,230,255,0.45)'); halo.addColorStop(1, 'rgba(120,230,255,0)');
    c.fillStyle = halo;
    c.fillRect(0, 0, VW, CANVAS_H);
    for (let i = 0; i < 70; i++) {
      c.fillStyle = i % 2 ? th.altarGlow : th.shrineGlow;
      c.globalAlpha = 0.25 + hash(i, 3) * 0.6;
      c.beginPath();
      c.arc(hash(i, 1) * VW, CANVAS_H - ((hash(i, 2) * CANVAS_H + time * (5 + i % 7)) % CANVAS_H), 0.4 + hash(i, 5) * 1.1, 0, Math.PI * 2);
      c.fill();
    }
    c.globalAlpha = 1;
    drawText(c, 'TRANSCENDENCE', Math.floor((VW - textWidth('TRANSCENDENCE', 3)) / 2), 34, th.hudFg, 3);
    drawText(c, 'THE FINAL UPGRADE - BEYOND 2010 ITSELF',
      Math.floor((VW - textWidth('THE FINAL UPGRADE - BEYOND 2010 ITSELF')) / 2), 64, th.hudAccent);
    drawText(c, 'KERNAGH REMAINS IN THE OLD SIGNAL',
      Math.floor((VW - textWidth('KERNAGH REMAINS IN THE OLD SIGNAL')) / 2), 78, th.hudFg);
  } else {
    c.fillStyle = '#000000';
    c.fillRect(0, 0, VW, CANVAS_H);
    // chunky mono blocks: you are stuck in 1979
    for (let i = 0; i < 20; i++) {
      c.fillStyle = '#ffffff';
      if (hash(i, 4) > 0.5) c.fillRect(Math.floor(hash(i, 1) * 62) * 4, Math.floor(hash(i, 2) * 46) * 4, 4, 4);
    }
    const big = g.loseWhy === 'derez' ? 'SIGNAL LOST' : 'KERNAGH ASCENDS';
    // The race loss reports where YOU actually got to, not a fixed 1979 line.
    const sub = g.loseWhy === 'derez'
      ? 'DEREZZED AT THE FLOOR OF HISTORY'
      : `YOU ARE LEFT AT T${g.winTier} ${TIERS[g.winTier].name}`;
    drawText(c, big, Math.floor((VW - textWidth(big, 2)) / 2), 40, '#ffffff', 2);
    drawText(c, sub, Math.floor((VW - textWidth(sub)) / 2), 70, '#ffffff');
  }
  const hiWin = win && g.winWhy !== 'circle';
  const mins = Math.floor(g.endTime / 60), secs = Math.floor(g.endTime % 60);
  const t = `TIME ${mins}:${secs < 10 ? '0' : ''}${secs}`;
  drawText(c, t, Math.floor((VW - textWidth(t)) / 2), 100, hiWin ? THEME[WIN_TIER].hudFg : '#ffffff');
  drawEndOptions(c, g, time, hiWin ? THEME[WIN_TIER].hudAccent : '#ffffff', hiWin ? THEME[WIN_TIER].hudFg : '#ffffff', 122);
}

// ---------- main entry ----------

// Legacy contract, used by the editor and the asset sheet as well as the game:
// draw the play area at 256x176 through the current transform. The PC tiers
// render at their native size and are squeezed down to fit.
let hiPrev: [HTMLCanvasElement, CanvasRenderingContext2D] | null = null;

export function renderPlay(c: CanvasRenderingContext2D, g: Game, envTier: number): void {
  if (envTier <= 2) attrRender(c, g, envTier);
  else if (envTier < HI_TIER) directRender(c, g, envTier);
  else {
    const S = tierScale(envTier);
    if (!hiPrev) { const cv = document.createElement('canvas'); hiPrev = [cv, cv.getContext('2d')!]; }
    const [cv, k] = hiPrev;
    sizeTo(cv, SCR_W * S, SCR_H * S);
    k.setTransform(S, 0, 0, S, 0, 0);
    hiresRender(k, g, envTier, SCR_W);
    c.drawImage(cv, 0, 0, SCR_W, SCR_H);
  }
}

function sizeTo(cv: HTMLCanvasElement, w: number, h: number): void {
  w = Math.round(w); h = Math.round(h);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
}

// Size the visible canvas for the tier whose screen is being shown, and set
// the transform so everything downstream draws in logical units.
function fit(c: CanvasRenderingContext2D, tier: number): void {
  const S = tierScale(tier), vw = tierViewW(tier), cv = c.canvas;
  const w = Math.round(vw * S), h = Math.round(CANVAS_H * S);
  if (cv.width !== w || cv.height !== h) {
    cv.width = w; cv.height = h;
    cv.style.imageRendering = tier >= 7 ? 'auto' : 'pixelated';
    cv.parentElement?.style.setProperty('--ar', String(vw / CANVAS_H));
  }
  c.setTransform(S, 0, 0, S, 0, 0);
  c.imageSmoothingEnabled = false;
  c.globalAlpha = 1;
  VW = vw;
  setFontMode(tier >= 7 ? 2 : tier >= HI_TIER ? 1 : 0);
}

// The play area at a tier's native size, into an offscreen buffer.
function playInto(cv: HTMLCanvasElement, k: CanvasRenderingContext2D, g: Game, tier: number): void {
  const S = tierScale(tier), vw = tierViewW(tier);
  sizeTo(cv, vw * S, SCR_H * S);
  k.setTransform(S, 0, 0, S, 0, 0);
  if (tier >= HI_TIER) hiresRender(k, g, tier, vw);
  else renderPlay(k, g, tier);
}

export function render(c: CanvasRenderingContext2D, g: Game, time: number): void {
  if (g.mode !== 'play') {
    const win = g.mode === 'win';
    fit(c, !win || g.winWhy === 'circle' ? 0 : g.winWhy === 'elimination' ? (g.winTier >= HI_TIER ? g.winTier : 0) : WIN_TIER);
  }
  if (g.mode === 'loading') { renderLoading(c, g, time); return; }
  if (g.mode === 'title') {
    if (sxTitleScreen(c, time)) return;
    const phase = Math.floor(time / 6) % 3;
    if (phase === 1) renderGuide(c, time);
    else if (phase === 2) renderScoresScreen(c, time);
    else renderTitle(c, g, time);
    return;
  }
  if (g.mode === 'win') { renderEnd(c, g, true, time); return; }
  if (g.mode === 'lose') { renderEnd(c, g, false, time); return; }
  if (g.mode === 'void') { renderVoid(c, time); return; }

  const tier = g.player.tier;
  fit(c, tier);
  const rippleT = g.ripple >= 0 ? g.time - g.ripple : 99;
  if (rippleT < 1) {
    // The old-tier scene hides behind a shrinking sliver and the world
    // barely moves in one second: capture it once at ripple start, and
    // re-render only the new tier each frame. Either buffer may be a
    // different size from the canvas; the composite stretches them to fit.
    if (rippleSnapAt !== g.ripple) {
      rippleSnapAt = g.ripple;
      playInto(offA, offACtx, g, g.rippleFrom);
    }
    playInto(offB, offBCtx, g, tier);
    c.drawImage(offA, 0, 0, VW, SCR_H);
    const sweep = clamp(rippleT * 1.15, 0, 1) * VW;
    c.save();
    c.beginPath();
    c.rect(0, 0, sweep, SCR_H);
    c.clip();
    c.drawImage(offB, 0, 0, VW, SCR_H);
    c.restore();
    c.fillStyle = '#ffffff';
    c.globalAlpha = 0.8;
    c.fillRect(sweep - 1, 0, 3, SCR_H);
    c.globalAlpha = 1;
  } else if (tier >= HI_TIER) {
    hiresRender(c, g, tier, VW);
  } else {
    renderPlay(c, g, tier);
  }
  // Pushstone progress: same idiom as the channel bar, drawn over either
  // pipeline above the player's head.
  if (g.push) {
    const sx = Math.round(g.player.x - g.camX) - 8, sy = Math.round(g.player.y - g.camY) - AVA_YOFF - 2;
    const fill = Math.floor(clamp(g.push.t / PUSH_CFG.holdSecs, 0, 1) * 16);
    c.fillStyle = '#000000';
    c.fillRect(sx, sy - 5, 16, 3);
    c.fillStyle = g.player.tier <= 2 ? SPECTRUM[11] : '#8fe0d8';
    c.fillRect(sx + 1, sy - 4, Math.max(1, fill - 2), 1);
  }
  sxWorld(c, g, VW);
  if (tier >= HI_TIER) drawHudHi(c, g, tier, VW);
  else drawHUD(c, g);
  sxOverlay(c, g, time, VW);
}
