/**
 * How an avatar's hair and clothes sway, said the way VRM says it: `secondaryAnimation` in VRM 0.x, the VRMC_springBone
 * extension in 1.0. Works on a glTF's JSON, from what the nodes say (`extras.sway`,
 * `extras.swayBodies`), which is taken off them here. So an avatar keeps its physics from one version to the other, and
 * one that was given some carries it out.
 *
 *   A chain is one node after another with `sway`, from the first whose parent has none. 0.x names only the first and lets
 *   everything below it move; 1.0 lists every joint of one line, and the last only says where the line ends.
 *   A round shape with two ends is a row of balls in 0.x, which knows only balls. Its places are in Unity's axes (z turned).
 */
import { swayBodiesOf, swayOf, type SwayBody } from "./pmx-physics.ts";
import type { Vec3 } from "./usd-math.ts";

type Json = Record<string, unknown>;

interface Moving { stiffness: number; drag: number; gravity: number; gravityDir: Vec3; radius: number; meets: number[]; kind: string | null }

const round = (v: number) => Math.round(v * 1e5) / 1e5;
const LABEL: Record<string, string> = { hair: "Hair", cloth: "Clothes", sleeve: "Sleeves", tail: "Tail" };

function read(node: Json): Moving | null {
  const extras = (node.extras ?? {}) as Json, s = swayOf(extras);
  if (!s) return null;
  const own = extras.sway as Json, dir = own.gravityDir;
  return {
    ...s,
    gravity: typeof own.gravity === "number" ? own.gravity : 0,
    gravityDir: Array.isArray(dir) && dir.length === 3 ? (dir as Vec3) : [0, -1, 0],
    kind: typeof own.kind === "string" ? own.kind : null,
  };
}

/** Every line of swaying bones, held end first. A bone that forks starts a line for every other branch. */
export function swayLines(nodes: Json[], skip: Set<number> = new Set()): number[][] {
  const sways = nodes.map((n, i) => !skip.has(i) && swayOf((n.extras ?? {}) as Json) !== null), parent = new Map<number, number>();
  nodes.forEach((n, i) => { for (const c of (n.children as number[] | undefined) ?? []) parent.set(c, i); });
  const lines: number[][] = [];
  const follow = (start: number) => {
    const line = [start];
    lines.push(line);
    for (let i = start; ;) {
      const next = ((nodes[i].children as number[] | undefined) ?? []).filter((c) => sways[c]);
      if (!next.length) return;
      for (const other of next.slice(1)) follow(other);
      line.push((i = next[0]));
    }
  };
  nodes.forEach((_, i) => { if (sways[i] && !sways[parent.get(i) ?? -1]) follow(i); });
  return lines;
}

/**
 * Writes the avatar's sway into its JSON and takes it off the nodes. `human` are the bones of the body, which never sway.
 * With `beside`, what the file says already stays, and this comes after it. Returns how many lines of bones it wrote.
 */
export function writeSprings(json: Json, version: "0" | "1", human: Set<number> = new Set(), beside = false): number {
  const nodes = (json.nodes as Json[] | undefined) ?? [], lines = swayLines(nodes, human);
  const bodies = nodes.flatMap((n, node) => swayBodiesOf((n.extras ?? {}) as Json).map((body) => ({ node, body })));
  const moving = lines.map((line) => line.map((i) => read(nodes[i])!));

  if (version === "1") {
    const used = [...new Set(moving.flatMap((m) => m.flatMap((s) => s.meets)))].filter((g) => bodies.some((b) => b.body.groups.includes(g))).sort((a, b) => a - b);
    const kept = bodies.filter((b) => b.body.groups.some((g) => used.includes(g)));
    const springs = lines.flatMap((line, k) => {
      if (line.length < 2) return [];
      const first = moving[k][0], groups = used.flatMap((g, i) => (first.meets.includes(g) ? [i] : []));
      return [{
        name: `${LABEL[first.kind ?? ""] ?? "Sway"} ${k + 1}`,
        joints: line.map((node, j) => { const s = moving[k][j]; return { node, hitRadius: round(s.radius), stiffness: round(s.stiffness), gravityPower: round(s.gravity), gravityDir: s.gravityDir, dragForce: round(s.drag) }; }),
        ...(groups.length ? { colliderGroups: groups } : {}),
      }];
    });
    clean(nodes);
    if (!springs.length) return 0;
    const all = (json.extensions as Json | undefined) ?? {}, own = (beside ? (all.VRMC_springBone as Json | undefined) : null) ?? {}, had = (key: string) => (own[key] as Json[] | undefined) ?? [];
    const colliders = [...had("colliders"), ...kept.map(({ node, body }) => ({ node, shape: body.to ? { capsule: { offset: body.at.map(round), radius: round(body.radius), tail: body.to.map(round) } } : { sphere: { offset: body.at.map(round), radius: round(body.radius) } } }))];
    const colliderGroups = [...had("colliderGroups"), ...used.map((g) => ({ name: `Body ${g + 1}`, colliders: kept.flatMap((b, i) => (b.body.groups.includes(g) ? [i + had("colliders").length] : [])) }))];
    for (const s of springs) if (s.colliderGroups) s.colliderGroups = s.colliderGroups.map((g) => g + had("colliderGroups").length);
    json.extensions = {
      ...all,
      VRMC_springBone: {
        ...own,
        specVersion: "1.0",
        ...(colliders.length ? { colliders } : {}),
        ...(colliderGroups.length ? { colliderGroups } : {}),
        springs: [...had("springs"), ...springs],
      },
    };
    json.extensionsUsed = [...new Set([...((json.extensionsUsed as string[] | undefined) ?? []), "VRMC_springBone"])];
    return springs.length;
  }

  const vrm = ((json.extensions as Json | undefined) ?? {}).VRM as Json | undefined;
  if (!vrm) return 0;
  // One entry for each bone that carries balls, for each set of groups they are in.
  const entries = new Map<string, { node: number; groups: number[]; colliders: Json[] }>();
  for (const { node, body } of bodies) {
    const key = `${node}:${body.groups.join(",")}`, entry = entries.get(key) ?? { node, groups: body.groups, colliders: [] };
    for (const at of balls(body)) entry.colliders.push({ offset: { x: round(at[0]), y: round(at[1]), z: round(-at[2]) }, radius: round(body.radius) });
    entries.set(key, entry);
  }
  const own = (beside ? (vrm.secondaryAnimation as Json | undefined) : null) ?? {}, had = (key: string) => (own[key] as Json[] | undefined) ?? [], after = had("colliderGroups").length;
  const list = [...entries.values()], groups = new Map<string, Json & { bones: number[] }>();
  // Only the first bone of a tree is named: what forks from it follows.
  const inside = new Set(lines.flatMap((line) => line.slice(1))), up = new Map<number, number>();
  nodes.forEach((n, i) => { for (const c of (n.children as number[] | undefined) ?? []) up.set(c, i); });
  const all = new Set(lines.flat());
  lines.forEach((line, k) => {
    if (inside.has(line[0]) || all.has(up.get(line[0]) ?? -1)) return;
    const s = moving[k][0], meets = list.flatMap((e, i) => (e.groups.some((g) => s.meets.includes(g)) ? [i + after] : []));
    const key = [s.kind, s.stiffness, s.drag, s.gravity, s.gravityDir, s.radius, s.meets].join("|"), group = groups.get(key);
    if (group) { group.bones.push(line[0]); return; }
    groups.set(key, {
      comment: LABEL[s.kind ?? ""] ?? "",
      stiffiness: round(s.stiffness),
      gravityPower: round(s.gravity),
      gravityDir: { x: s.gravityDir[0], y: s.gravityDir[1], z: s.gravityDir[2] ? -s.gravityDir[2] : 0 },
      dragForce: round(s.drag),
      center: -1,
      hitRadius: round(s.radius),
      bones: [line[0]],
      colliderGroups: meets,
    });
  });
  vrm.secondaryAnimation = { ...own, boneGroups: [...had("boneGroups"), ...groups.values()], colliderGroups: [...had("colliderGroups"), ...list.map(({ node, colliders }) => ({ node, colliders }))] };
  clean(nodes);
  return [...groups.values()].reduce((n, g) => n + g.bones.length, 0);
}

function balls(body: SwayBody): Vec3[] {
  const { at, to, radius } = body;
  if (!to) return [at];
  const long = Math.hypot(to[0] - at[0], to[1] - at[1], to[2] - at[2]), count = Math.min(8, Math.max(2, Math.ceil(long / (radius * 1.1)) + 1));
  return Array.from({ length: count }, (_, k) => [0, 1, 2].map((d) => at[d] + ((to[d] - at[d]) * k) / (count - 1)) as Vec3);
}

function clean(nodes: Json[]): void {
  for (const node of nodes) {
    const extras = node.extras as Json | undefined;
    if (!extras) continue;
    delete extras.sway;
    delete extras.swayBodies;
    if (!Object.keys(extras).length) delete node.extras;
  }
}
