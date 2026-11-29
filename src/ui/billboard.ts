// UI/UX overhaul, tactical: people stand on the top-down map as the same figures the strategic screens draw (a 3/4
// "billboard" view, as many 2D tactics games do), each in their own kit. A figure is drawn once from the SVG figure
// (src/ui/scene/figure.ts) into a cached image per look and pose, then placed on the canvas every frame with its
// motion: breathing at rest, a step bob and lean while moving, recoil and a muzzle flash when firing, a flinch when
// hit. Facing reads from a wedge on the ground and the figure turning left or right. People lying down (wounded or
// dead) keep the top-down drawing, which is right for something seen from above.
import { figureSvg, type FigureSpec } from "./scene/figure";
import { rollLook } from "../data/looks";
import { FRAMES } from "../data/mounts";
import { TS } from "../core/grid";
import type { Unit } from "../game/types";
import { sceneMotionOn } from "./scene/motion";

/** The game registers where an operative's own look comes from (their saved look, kit and weapon). */
export const figureSource: { op: ((opId: string) => FigureSpec | null) | null } = { op: null };

const MODEL_FOR: Record<string, string> = { rifle: "m1_garand", marksman: "m1903a4", shotgun: "m1897", mg: "bar", carbine: "m2_carbine", smg: "m3" };
const ARMOR_KINDS = ["armor", "armor_light", "armor_heavy", "hazmat", "leadsuit", "contsuit"];

/** The figure for a standing unit, or null for units drawn their own way (anomalies, objects, vehicles). */
export function specFor(u: Unit): FigureSpec | null {
  const look = rollLook(u.id + u.name);
  const armor = u.armorKind && ARMOR_KINDS.includes(u.armorKind) ? u.armorKind as FigureSpec["armor"] : "";
  const gunModel = u.gun ? MODEL_FOR[u.gun.type] : undefined;
  if (u.side === "mtf") {
    if (u.opId && figureSource.op) { const f = figureSource.op(u.opId); if (f) return { ...f, armor }; }
    if (u.guard) return { look, dress: "guard", headgear: "helmet", weapon: gunModel ?? "m2_carbine", armor };
    if (u.specialist === "researcher") return { look, dress: "labcoat" };
    if (u.specialist === "amnestics") return { look, dress: "suit" };
    return { look, dress: "field", headgear: "helmet", weapon: gunModel ?? "bar", armor };
  }
  if (u.side === "raider") return { look, dress: "insurgent", headgear: u.role === "commander" ? ["officer's cap", "#2a2a2a"] : "", weapon: gunModel ?? "m3", rank: u.role === "commander" ? 3 : 0 };
  if (u.side === "civilian") return u.researcher || u.specialist === "researcher" ? { look, dress: "labcoat" } : { look: rollLook(u.id + u.name, u.name.length % 3 === 0 ? "f" : "m"), sex: u.name.length % 3 === 0 ? "f" : "m", dress: "civilian" };
  if (u.side === "dclass" || u.side === "subject") return { look, dress: "dclass" };
  if (u.side === "zombie" && !u.flesh) return { look, dress: u.rioter ? "dclass" : "civilian", skinTone: u.rioter ? undefined : "#9aa588", injured: !u.rioter };
  return null;
}

// ---------- the image cache ----------
// The viewBox frames the figure with room for a raised weapon and headgear: x −150..250 (the aim pose points right),
// y −400..20, feet at the origin. Drawn at 3 pixels a unit-tenth, so it stays sharp when the map is scaled up.
const VB = { x: -150, y: -400, w: 400, h: 420 }, PX = 0.6;
const cache = new Map<string, { img: HTMLImageElement; ready: boolean }>();
function imageFor(spec: FigureSpec): HTMLImageElement | null {
  const key = JSON.stringify(spec);
  let e = cache.get(key);
  if (!e) {
    const img = new Image();
    e = { img, ready: false };
    const entry = e;
    img.onload = () => { entry.ready = true; };
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${VB.x} ${VB.y} ${VB.w} ${VB.h}" width="${VB.w * PX}" height="${VB.h * PX}">${figureSvg({ ...spec, still: true }, 0, 0, 1)}</svg>`;
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    cache.set(key, e);
    if (cache.size > 400) cache.delete(cache.keys().next().value!);
  }
  return e.ready ? e.img : null;
}
/** For tests and debugging: the units drawn standing in the most recent frames. */
export const billboardStats = { lastFrame: new Set<string>() };

// ---------- placing a figure ----------
// Idle breathing is ambient: System > Scene motion and reduced motion turn it off (checked once a second, not per
// figure per frame). Walking, recoil and flinches stay: they say what happened.
let ambientAt = -1e9, ambientOn = true;
const ambient = (now: number) => { if (now - ambientAt > 1000) { ambientAt = now; ambientOn = sceneMotionOn(); } return ambientOn; };
const lastSide = new Map<string, 1 | -1>();
/** How tall a standing person is on the map, and where their feet are within the tile. */
export const STAND = { height: TS * 1.6, foot: TS * 0.36 };
const UNIT = STAND.height / 340;   // canvas pixels per figure unit

export interface StandOpts { hurt: number; flash: boolean; kick: number; flinch: number; moving: boolean; moveAng: number; aim: boolean; panicked?: boolean; dim?: boolean; now: number }
/** Draws the unit standing at (cx, cy), the tile centre. False when its image isn't ready yet (draw a fallback). */
export function drawStanding(ctx: CanvasRenderingContext2D, u: Unit, cx: number, cy: number, ang: number, o: StandOpts): boolean {
  const base = specFor(u); if (!base) return false;
  const spec: FigureSpec = { ...base, pose: o.aim && base.weapon ? "aim" : base.pose, injured: base.injured || (u.hp > 0 && u.hp < u.maxHp / 2) };
  const img = imageFor(spec); if (!img) { imageFor({ ...base }); return false; }
  // turn to the side they face; straight up or down the map keeps the last side
  const cx0 = Math.cos(ang);
  if (Math.abs(cx0) > 0.2) lastSide.set(u.id, cx0 < 0 ? -1 : 1);
  const side = lastSide.get(u.id) ?? 1;
  const seed = (u.id.charCodeAt(u.id.length - 1) % 17) / 17;
  // motion: breathing at rest; a step bob and a lean while moving; recoil back along the facing; a flinch shake
  const breathe = o.moving || !ambient(o.now) ? 0 : Math.sin(o.now / 620 + seed * 6.28) * 0.012;
  const bob = o.moving ? Math.abs(Math.sin(o.now / 52)) * 2.2 : 0;
  const lean = o.moving ? Math.cos(o.moveAng) * 0.07 : 0;
  const kx = -Math.cos(ang) * o.kick * 1.3, ky = -Math.sin(ang) * o.kick * 0.6;
  const shake = o.flinch ? Math.sin(o.flinch * 40) * 2 * (1 - o.flinch) : 0;
  const fx = cx + kx + shake, fy = cy + STAND.foot + ky - bob;
  ctx.save();
  // a soft contact shadow, then the figure
  ctx.fillStyle = "rgba(0,0,0,.35)"; ctx.beginPath(); ctx.ellipse(cx, cy + STAND.foot + 1, TS * 0.32, TS * 0.1, 0, 0, Math.PI * 2); ctx.fill();
  ctx.translate(fx, fy); ctx.rotate(lean); ctx.scale(side, 1 + breathe);
  const filters: string[] = [];
  if (o.hurt > 0) filters.push(`brightness(${1 + o.hurt * 0.6}) sepia(${o.hurt}) saturate(${1 + o.hurt * 5}) hue-rotate(-35deg)`);
  if (o.panicked) filters.push("grayscale(.75) brightness(.85)");
  if (o.dim) filters.push("brightness(.7)");
  if (filters.length) ctx.filter = filters.join(" ");
  const w = VB.w * UNIT, h = VB.h * UNIT;
  ctx.drawImage(img, VB.x * UNIT, VB.y * UNIT, w, h);
  billboardStats.lastFrame.add(u.id); if (billboardStats.lastFrame.size > 64) billboardStats.lastFrame.clear();
  ctx.filter = "none";
  // the muzzle flash at the end of the shouldered weapon
  if (o.flash && spec.pose === "aim" && spec.weapon) {
    const f = FRAMES[spec.weapon] ?? FRAMES.m1_garand, mx = ((spec.sex === "f" ? 41 : 46) - 34 + f.muzzle * 0.235 + 8) * UNIT, my = -262 * UNIT;
    const g = ctx.createRadialGradient(mx, my, 0, mx, my, 9);
    g.addColorStop(0, "rgba(255,246,210,1)"); g.addColorStop(0.4, "rgba(255,190,90,.9)"); g.addColorStop(1, "rgba(255,120,40,0)");
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(mx, my, 9, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
  return true;
}

/** The facing wedge on the ground, in the side's colour: where this person is looking, for sight and SCP-173. */
export function facingWedge(ctx: CanvasRenderingContext2D, cx: number, cy: number, ang: number, col: string) {
  const r0 = TS * 0.42, r1 = TS * 0.62, spread = 0.38, y = cy + STAND.foot * 0.55;
  ctx.save(); ctx.translate(cx, y); ctx.scale(1, 0.55);
  ctx.fillStyle = col; ctx.globalAlpha = 0.85;
  ctx.beginPath(); ctx.moveTo(Math.cos(ang - spread) * r0, Math.sin(ang - spread) * r0); ctx.lineTo(Math.cos(ang) * r1, Math.sin(ang) * r1); ctx.lineTo(Math.cos(ang + spread) * r0, Math.sin(ang + spread) * r0); ctx.closePath(); ctx.fill();
  ctx.restore();
}
