/**
 * The bodies that hair and clothes sway against, as an avatar carries them.
 *
 * VRM SAYS IT AS SPRING BONES. A strand of hair, a skirt panel, a sleeve or a ribbon is a chain of bones, each with a
 * stiffness, a drag and a thickness, and round and long bodies on the head, the chest, the arms and the legs that keep the
 * chain outside. Both sit on the nodes (`extras.sway`, `extras.swayBodies`).
 *
 * MMD SAYS IT AS RIGID BODIES AND JOINTS (Bullet physics). So each bone that sways becomes a capsule from its own place to
 * the next bone of the chain, hung from the one above it by a joint that turns and does not stretch; the first of a chain
 * hangs from a small body that rides on the bone the chain grows from; and each of the avatar's own round bodies becomes a
 * body that rides on its bone and pushes the capsules out. A chain meets exactly the bodies its author let it meet.
 *
 * WHAT HOLDS THE HAIR'S SHAPE. In VRM a strand springs back to the shape it was drawn in and hardly feels gravity. MMD's
 * gravity is always on, and a spring strong enough to carry a long strand shakes. So the joint's own limits carry it: from
 * the shape it was drawn in, a link may sink by half a degree and lift or swing by much more, less the stiffer the
 * avatar's author made it. A soft spring brings it back. Checked by playing dances on Bullet itself (babylon-mmd), where a
 * strand at rest stays within a few degrees of the drawing and nothing shakes.
 */

import type { Vec3 } from "./usd-math.ts";

/** How a bone sways, as VRM says it: how hard it springs back (0 to 4, most hair about 0.5 to 1), its drag (0 to 1), its
 *  thickness in metres, and the groups of bodies that push it out. */
export interface Sway { stiffness: number; drag: number; radius: number; meets: number[] }
/** A body that rides on a bone: a ball, or the length between two points; in metres, in the bone's own space. */
export interface SwayBody { at: Vec3; to: Vec3 | null; radius: number; groups: number[] }

const triple = (v: unknown): Vec3 | null => (Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n)) ? (v as Vec3) : null);
const numbers = (v: unknown): number[] => (Array.isArray(v) ? v.filter((n): n is number => typeof n === "number" && Number.isFinite(n)) : []);
const finite = (v: unknown, other: number) => (typeof v === "number" && Number.isFinite(v) ? v : other);

/** What a node says about its sway, or null. */
export function swayOf(extras: Record<string, unknown>): Sway | null {
  const s = extras.sway as Record<string, unknown> | undefined;
  if (typeof s !== "object" || s === null) return null;
  return { stiffness: finite(s.stiffness, 1), drag: finite(s.drag, 0.4), radius: finite(s.radius, 0.01), meets: numbers(s.meets) };
}
export function swayBodiesOf(extras: Record<string, unknown>): SwayBody[] {
  return (Array.isArray(extras.swayBodies) ? extras.swayBodies : []).flatMap((b: unknown) => {
    const body = b as Record<string, unknown> | null, at = triple(body?.at), radius = finite(body?.radius, 0);
    return body && at && radius > 0 ? [{ at, to: triple(body.to), radius, groups: numbers(body.groups) }] : [];
  });
}

/** In MMD's units and axes, as the file holds it. */
export interface PmxBody {
  name: string;
  bone: number;
  group: number;
  /** One bit for each group it meets. */
  meets: number;
  shape: 0 | 1 | 2;
  size: Vec3;
  at: Vec3;
  turn: Vec3;
  mass: number;
  slow: number;
  slowTurn: number;
  /** 0 rides on its bone; 1 moves by physics, and its bone with it. */
  mode: 0 | 1;
}
export interface PmxJoint { name: string; a: number; b: number; at: Vec3; turn: Vec3; low: Vec3; high: Vec3; spring: Vec3 }

export interface PhysicsInput {
  /** Every bone of the model: its place in metres, facing +Z, and its parent (-1 for none). */
  bones: { name: string; at: Vec3; parent: number }[];
  sway: Map<number, Sway>;
  /** By bone, already in the model's space. */
  bodies: { bone: number; at: Vec3; to: Vec3 | null; radius: number; groups: number[] }[];
  /** The bones some part of the mesh hangs on. */
  used: Set<number>;
  /** Metres in one MMD unit. */
  unit: number;
}

const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const size = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const unitOf = (a: Vec3): Vec3 => { const n = size(a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
const clamp = (v: number, low: number, high: number) => Math.max(low, Math.min(high, v));
const RAD = Math.PI / 180;

/** The three angles MMD writes a turn with (about Y, then X, then Z), from the axes it turns x, y and z to. */
function angles(x: Vec3, y: Vec3, z: Vec3): Vec3 {
  return [Math.asin(clamp(-z[1], -1, 1)), Math.atan2(z[0], z[2]), Math.atan2(x[1], y[1])];
}

/** How near two lengths come to each other. */
function between(p1: Vec3, q1: Vec3, p2: Vec3, q2: Vec3): number {
  const d1 = add(q1, p1, -1), d2 = add(q2, p2, -1), r = add(p1, p2, -1);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  let s = 0, t = 0;
  if (a > 1e-12 || e > 1e-12) {
    if (a <= 1e-12) t = clamp(f / e, 0, 1);
    else {
      const c = dot(d1, r);
      if (e <= 1e-12) s = clamp(-c / a, 0, 1);
      else {
        const b = dot(d1, d2), denom = a * e - b * b;
        s = denom > 1e-12 ? clamp((b * f - c * e) / denom, 0, 1) : 0;
        t = (b * s + f) / e;
        if (t < 0) (t = 0), (s = clamp(-c / a, 0, 1));
        else if (t > 1) (t = 1), (s = clamp((b - c) / a, 0, 1));
      }
    }
  }
  return size(add(add(p1, d1, s), add(p2, d2, t), -1));
}

/** The group of the bodies that ride on bones, and the one of what must touch nothing. */
const RIDES = 0, ALONE = 15;
/** No thinner than this, in metres: thinner capsules slip through a body in one step. */
const THIN = 0.004;
/** Spring bones that are part of the body, as VRoid and most rigs name them. */
const BODY = /bust|breast|chest|胸|乳/i;
/** A shorter link has no body of its own and rides on the one before it: a body this small does not hold still. */
const SHORT = 0.03;
/** Each link weighs this much of the one above it, so that what hangs below pulls little on what holds it. */
const LIGHTER = 0.6;
/** How far a link may sink from the shape it was drawn in, in degrees. */
const SINKS = 0.5;
/** MMD steps its physics about 65 times a second: a spring that turns a link further than this in a step shakes it. */
const STEP = 1 / 65;

export function buildPhysics({ bones, sway, bodies: ridden, used, unit }: PhysicsInput): { bodies: PmxBody[]; joints: PmxJoint[]; chains: number } {
  // MMD's Z runs the other way.
  const mmd = (p: Vec3): Vec3 => [p[0] / unit, p[1] / unit, -p[2] / unit];
  const kids = new Map<number, number[]>();
  bones.forEach((b, i) => { if (b.parent >= 0) kids.set(b.parent, [...(kids.get(b.parent) ?? []), i]); });
  // A bone moves when some of the mesh hangs on it or on one further down its chain; the last bone of a chain often only
  // says where the chain ends.
  const moves = new Set<number>();
  const visit = (i: number): boolean => {
    let any = used.has(i);
    for (const k of kids.get(i) ?? []) if (sway.has(k) && visit(k)) any = true;
    if (any && sway.has(i)) moves.add(i);
    return any;
  };
  for (const i of sway.keys()) if (!sway.has(bones[i].parent)) visit(i);

  const ends = (i: number): Vec3 => {
    const next = (kids.get(i) ?? []).filter((k) => sway.has(k));
    const chosen = next.filter((k) => moves.has(k)).length ? next.filter((k) => moves.has(k)) : next.length ? next : (kids.get(i) ?? []);
    if (chosen.length) return chosen.reduce<Vec3>((sum, k) => add(sum, bones[k].at, 1 / chosen.length), [0, 0, 0]);
    const from = bones[bones[i].parent]?.at;
    const along = from ? add(bones[i].at, from, -1) : ([0, -1, 0] as Vec3);
    return add(bones[i].at, unitOf(size(along) > 1e-4 ? along : [0, -1, 0]), clamp(size(along), 0.02, 0.07));
  };

  // Each different set of bodies a chain may meet is a group of its own.
  const sets = new Map<string, number>();
  const setOf = (s: Sway) => {
    const key = [...new Set(s.meets)].sort((a, b) => a - b).join(",");
    if (!key) return ALONE;
    if (!sets.has(key)) sets.set(key, Math.min(ALONE - 1, sets.size + 1));
    return sets.get(key)!;
  };
  const order = [...moves].sort((a, b) => a - b);
  for (const i of order) setOf(sway.get(i)!);

  const out: PmxBody[] = [], joints: PmxJoint[] = [];
  const still = ridden.flatMap((r) => {
    let meets = 0;
    for (const [key, group] of sets) if (key.split(",").some((g) => r.groups.includes(Number(g)))) meets |= 1 << group;
    return meets ? [{ ...r, to: r.to && size(add(r.to, r.at, -1)) > 1e-4 ? r.to : null, meets }] : [];
  });
  for (const body of still) {
    const a = mmd(body.at), b = mmd(body.to ?? body.at), y = body.to ? unitOf(add(b, a, -1)) : ([0, 1, 0] as Vec3);
    const x = unitOf(cross(Math.abs(y[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], y));
    out.push({
      name: `${bones[body.bone].name}_body`, bone: body.bone, group: RIDES, meets: body.meets, shape: body.to ? 2 : 0,
      size: [body.radius / unit, size(add(b, a, -1)), 0], at: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], turn: body.to ? angles(x, y, cross(x, y)) : [0, 0, 0],
      mass: 1, slow: 0.5, slowTurn: 0.5, mode: 0,
    });
  }

  // How many links the longest strand through a bone has: what each may sink adds up along it.
  const counted = new Map<number, number>();
  const below = (i: number): number => 1 + Math.max(0, ...(kids.get(i) ?? []).filter((k) => moves.has(k)).map(below));
  const links = (i: number) => {
    if (!counted.has(i)) {
      let up = 0;
      for (let k = bones[i].parent; k >= 0 && moves.has(k); k = bones[k].parent) up++;
      counted.set(i, up + below(i));
    }
    return counted.get(i)!;
  };

  // The weight that hangs from a bone, itself included, and the sum of the places it is at.
  const hangs = (i: number): [number, Vec3] => {
    const mid = add(bones[i].at, ends(i)), own = Math.max(0.001, size(add(ends(i), bones[i].at, -1)));
    let weight = own, sum: Vec3 = [mid[0] * own / 2, mid[1] * own / 2, mid[2] * own / 2];
    for (const k of kids.get(i) ?? []) if (moves.has(k)) {
      const [w, at] = hangs(k);
      weight += w * LIGHTER;
      sum = add(sum, at, LIGHTER);
    }
    return [weight, sum];
  };

  const holder = new Map<number, number>();
  const holds = (bone: number) => {
    if (!holder.has(bone)) {
      holder.set(bone, out.length);
      out.push({ name: `${bones[bone].name}_root`, bone, group: ALONE, meets: 0, shape: 0, size: [0.01 / unit, 0, 0], at: mmd(bones[bone].at), turn: [0, 0, 0], mass: 1, slow: 0.5, slowTurn: 0.5, mode: 0 });
    }
    return holder.get(bone)!;
  };

  const rides = new Set<number>();
  const bodyOf = new Map<number, number>();
  let chains = 0;
  // Parents first, whatever order the bones are in.
  const walk = (i: number, above: number, level: number) => {
    const s = sway.get(i)!, from = bones[i].at;
    let to = ends(i), long = size(add(to, from, -1)), last = i;
    // The first link of a chain that is short is one body with the next: what is left of it could not hold still.
    while (above < 0 && long < SHORT) {
      const next = (kids.get(last) ?? []).filter((k) => moves.has(k));
      if (next.length !== 1) break;
      rides.add(last = next[0]);
      to = ends(last);
      long = size(add(to, from, -1));
    }
    // What several strands grow from holds them: swinging it would swing all of the hair, scalp and all.
    const holdsAll = above < 0 && (kids.get(last) ?? []).filter((k) => moves.has(k)).length > 1;
    let on = above;
    if (!rides.has(i) && !holdsAll && long > SHORT) {
      if (above < 0) (on = holds(Math.max(0, bones[i].parent))), chains++;
      // As thick as its author made it, as far as it starts outside the bodies it meets: one that starts inside a body
      // (the roots of the hair, in the head) would be thrown out of it, so it meets none.
      let thick = Math.min(clamp(s.radius, THIN, 0.06), long / 2), group = setOf(s);
      for (const body of still) {
        if (group === ALONE || !(body.meets & (1 << group))) continue;
        const gap = between(from, to, body.at, body.to ?? body.at) - body.radius;
        if (gap < THIN) group = ALONE;
        else thick = Math.min(thick, gap * 0.95);
      }
      const a = mmd(from), b = mmd(to), y = unitOf(add(a, b, -1)); // up the strand, so that a strand that hangs is not turned
      // The turn that lifts or sinks it: level, and across the way to the middle of all that hangs here, which in a curl is
      // not the way the link itself points.
      const [weight, middle] = hangs(i), out2 = unitOf(add(a, mmd([middle[0] / weight, middle[1] / weight, middle[2] / weight]), -1));
      const leans = Math.hypot(out2[0], out2[2]), pull: Vec3 = leans > 0.02 ? unitOf(cross([0, 1, 0], out2)) : [1, 0, 0];
      const flat = add(pull, y, -dot(pull, y)), across = size(flat) > 0.2 ? unitOf(flat) : unitOf(cross(y, Math.abs(y[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));
      const z = cross(across, y), turn = angles(across, y, z);
      const length = long / unit, mass = Math.max(0.05, LIGHTER ** level);
      const me = out.length;
      out.push({
        name: bones[i].name, bone: i, group, meets: group === ALONE ? 0 : 1 << RIDES, shape: 2,
        size: [thick / unit, Math.max(0.01, length - (2 * thick) / unit), 0], at: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], turn,
        mass, slow: 0.98, slowTurn: 0.999, mode: 1,
      });
      // The stiffer, the less it swings: about 24 degrees a link for soft hair, 8 for a stiff ribbon. What is part of the
      // body only gives a little.
      const swings = (BODY.test(bones[i].name) ? 5 : clamp(28 - s.stiffness * 14, 8, 24)) * RAD;
      // A strand that hangs straight down is held by gravity itself. The more it stands out, the less it may sink (which is
      // the high side of the turn about X, as Bullet counts it: measured, not derived).
      const sinks = Math.min(swings, (SINKS / Math.max(1, links(i) / 3)) * RAD + swings * clamp(1 - leans * 25, 0, 1));
      const inertia = (mass * length * length) / 3, most = inertia * (0.5 / STEP) ** 2, wanted = inertia * clamp(300 + s.stiffness * 400, 200, 1200);
      const spring = Math.min(most, wanted);
      joints.push({
        name: bones[i].name, a: on, b: me, at: a, turn,
        // Locked about its own length: a thin capsule has next to no inertia there, and a spring makes it tremble.
        low: [-swings, 0, -swings], high: [sinks, 0, swings], spring: [spring, 0, spring],
      });
      bodyOf.set(i, me);
      on = me;
    }
    for (const k of kids.get(i) ?? []) if (moves.has(k)) walk(k, on, on === above ? level : level + 1);
  };
  // A ribbon on a strand of hair hangs from that strand's body, so the strand comes first.
  const above = (i: number) => { const up: number[] = []; for (let k = bones[i].parent; k >= 0; k = bones[k].parent) up.push(k); return up; };
  for (const { i, up } of order.filter((i) => !moves.has(bones[i].parent)).map((i) => ({ i, up: above(i) })).sort((a, b) => a.up.length - b.up.length)) {
    const strand = up.find((k) => bodyOf.has(k));
    walk(i, strand === undefined ? -1 : bodyOf.get(strand)!, strand === undefined ? 0 : 1);
  }
  return bodyOf.size ? { bodies: out, joints, chains } : { bodies: [], joints: [], chains: 0 };
}
