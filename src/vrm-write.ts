/**
 * Writes VRM avatars: a rigged humanoid (an FBX from Mixamo, Unity or Unreal, a GLB from
 * Ready Player Me, Blender or an AI generator, a VRM of the other version) becomes a .vrm that VTuber apps load
 * (VSeeFace, Warudo, VMagicMirror, 3tene, VRoid Hub, cluster, three-vrm). It runs in Node and in a
 * web page alike; image re-encoding is handed in.
 *
 * Every converter opens a model as one GLB first, so this reads a glTF Document and writes in five steps:
 *
 *   MAP       VRM's humanoid bones are found on the skeleton (mapHumanoid): the hands, feet and head by their
 *             names (Mixamo, Unreal, Unity, VRoid, Rigify, Character Creator, Daz, Tripo, MMD), or by the
 *             skeleton's shape when its names say nothing; everything between them by the tree itself (hips
 *             join the legs and the head, the chest is where the arms branch, an arm's last two bones before
 *             the hand are its upper and lower arm). Twist and helper bones stay in the file, unmapped. A VRM
 *             opened here keeps its author's own map (on the nodes as `extras.humanBone`).
 *   FACE      VRM 1.0 avatars face +Z, VRM 0.x avatars -Z, and the character's left is found from its own left
 *             leg and arm, so a model exported facing any way is turned to face where VRM wants it.
 *   T-POSE    VRM apps read the rest pose as a T-pose: arms that rest lower (an A-pose) are raised level and
 *             legs straightened, and the mesh is re-bound in that pose (its vertices posed by its own skin).
 *   NORMALIZE every node is left with no rotation and no scale, its world position kept (UniVRM's normalized
 *             skeleton, which VRM 0.x requires and every VRM reader handles): the skinned vertices, normals,
 *             tangents and blend shapes are baked into that space and the inverse bind matrices become plain
 *             translations. Feet stand on y = 0 with the hips over the origin; a skeleton in centimetres or
 *             millimetres is brought to metres. Animations are left out (VRM apps animate the avatar).
 *   VRM DATA  the humanoid map, meta (name, author, and the strictest license, which only the author can loosen),
 *             first-person and look-at settings, and the expressions found among its blend shapes (VRoid,
 *             ARKit, VRChat, Oculus visemes, MMD): blink, the five mouth vowels, joy, anger, sorrow, fun,
 *             surprise. VRM 0.x also gets each material as "VRM_USE_GLTFSHADER", so UniVRM keeps its glTF look.
 *
 *   PHYSICS   how its hair and clothes sway, where the model says so (sway-write.ts): spring bones in either version.
 *
 * Textures VRM readers cannot decode (WebP, AVIF) are redrawn to PNG or JPEG by the caller; compressed meshes
 * are written uncompressed, since UniVRM reads neither Draco nor meshopt.
 */

import { Document, Logger, VertexLayout, WebIO, type Accessor, type Mesh, type Node, type Primitive, type PrimitiveTarget, type Texture } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { dequantize, prune } from "@gltf-transform/functions";
import { readGlbChunks, writeGlb } from "./gltf-container.ts";
import { swayBodiesOf, swayOf } from "./pmx-physics.ts";
import { writeSprings } from "./sway-write.ts";
import { fromArray, identity, multiply, normalMatrix, rotationAxis, scaling, transformPoint, translation, type Mat4, type Vec3 } from "./usd-math.ts";

type Json = Record<string, unknown>;

export type VrmVersion = "0" | "1";

export interface VrmWriteOptions {
  version: VrmVersion;
  /** The avatar's name, as VRM apps list it. */
  name: string;
  /** Who made it (VRM 1.0 requires at least one author). */
  author: string;
  /** Keep separate VRM 1.0 credits when round-tripping a source avatar. */
  authors?: string[];
  /** A PNG portrait of the avatar, shown in VRM apps' avatar lists. */
  thumbnail?: Uint8Array | null;
  /** Shaded as anime characters are in VRM apps (MToon): a flat light side, a slightly darker shadow side, and no relief
   *  or gloss maps. Without it the avatar keeps the materials it came with. */
  toon?: boolean;
}

/** A texture as PNG or JPEG (the only images VRM readers decode), or null when it cannot be redrawn. */
export type VrmImageOp = (texture: Texture) => Promise<{ bytes: Uint8Array; mimeType: "image/png" | "image/jpeg" } | null>;

export interface VrmWriteResult {
  bytes: Uint8Array;
  /** Humanoid bones mapped, fingers included. */
  bones: number;
  fingers: boolean;
  /** The expression presets found among the blend shapes, in VRM 1.0's names. */
  expressions: string[];
  triangles: number;
  /** The avatar's height in metres, feet to the top of the head. */
  heightM: number;
  /** Lines of bones that sway, as the avatar said they do. */
  springs: number;
  notes: string[];
}

/** Said as it is: what the model lacks for a VRM, or which version it fits. */
export class VrmWriteError extends Error {}

// ---------------------------------------------------------------------------------------------------------
// VRM's humanoid bones, in VRM 1.0's names (VRM 0.x names the thumb one step further out: see THUMB_0X).

const SIDES = ["left", "right"] as const;
type Side = (typeof SIDES)[number];
const FINGERS = ["Thumb", "Index", "Middle", "Ring", "Little"] as const;
type Finger = (typeof FINGERS)[number];
const FINGER_PARTS: Record<Finger, readonly [string, string, string]> = {
  Thumb: ["Metacarpal", "Proximal", "Distal"],
  Index: ["Proximal", "Intermediate", "Distal"],
  Middle: ["Proximal", "Intermediate", "Distal"],
  Ring: ["Proximal", "Intermediate", "Distal"],
  Little: ["Proximal", "Intermediate", "Distal"],
};

/** Every bone VRM 1.0 names, parents before children (the order the map is written in). */
export const HUMAN_BONES: string[] = [
  "hips", "spine", "chest", "upperChest", "neck", "head", "leftEye", "rightEye", "jaw",
  ...SIDES.flatMap((s) => [`${s}UpperLeg`, `${s}LowerLeg`, `${s}Foot`, `${s}Toes`]),
  ...SIDES.flatMap((s) => [`${s}Shoulder`, `${s}UpperArm`, `${s}LowerArm`, `${s}Hand`]),
  ...SIDES.flatMap((s) => FINGERS.flatMap((f) => FINGER_PARTS[f].map((p) => `${s}${f}${p}`))),
];

const LIMBS = ["UpperArm", "LowerArm", "Hand", "UpperLeg", "LowerLeg", "Foot"];
const REQUIRED_1 = ["hips", "spine", "head", ...SIDES.flatMap((s) => LIMBS.map((l) => `${s}${l}`))];
const REQUIRED_0 = [...REQUIRED_1, "chest", "neck"];

/** VRM 1.0 thumb bone -> VRM 0.x thumb bone. */
const THUMB_0X: Record<string, string> = { ThumbMetacarpal: "ThumbProximal", ThumbProximal: "ThumbIntermediate", ThumbDistal: "ThumbDistal" };
function boneName0(bone: string): string {
  const m = bone.match(/^(left|right)(Thumb(?:Metacarpal|Proximal|Distal))$/);
  return m ? `${m[1]}${THUMB_0X[m[2]]}` : bone;
}

// ---------------------------------------------------------------------------------------------------------
// Names: what a bone's name says about its side and what it is.

/** Words rig tools put in front of or around every bone name, which say nothing about the bone. */
const NOISE = new Set(["j", "bip", "bip01", "bip001", "def", "cc", "base", "b", "rig", "armature", "mixamorig", "skeleton", "joint", "jnt", "bone", "bn", "adj", "c", "f", "valvebiped", "npc", "ue", "sk", "root"]);
/** Non-deforming rig layers (Blender Rigify ORG/MCH/FK/IK/TWEAK, control/driver/target rigs) whose bones may share
 *  the same base name as real deform bones ("ORG-foot.L" beside "DEF-foot.L", "ik_foot_l" beside "foot_l"). */
const NON_DEFORM = new Set(["org", "mch", "ik", "fk", "tweak", "mech", "ctrl", "ctl", "drv", "tgt", "target", "vis"]);
/** Bones that ride along a limb without being one of its segments (twist, roll and helper bones). MMD names
 *  its own in Japanese: 捩 (twist: 腕捩, 手捩), キャンセル and ダミー, and a letter after the name for the shoulder's
 *  parent and cancel bones (肩P, 肩C), the legs' deform copies (足D, ひざD) and tip bones (足先EX). Without them
 *  a PMX arm read 腕捩 as the shoulder and ひじ as the upper arm. */
const HELPER = /twist|roll|share|helper|corrective|aux|^aim|ik$|^ik|pole|nub|end$|tip|top|attach|weapon|prop|socket|offset|target|ctrl|control|dummy|null|lookat|scale|sleeve|cloth|skirt|hair|breast|bust|ribbon|tail|sec$|捩|キャンセル|ダミー|[぀-ヿ一-龯](?:[pcd]|ex)$/;

interface Parsed {
  side: Side | null;
  /** The name's words, lower case, without side, numbers and rig noise. */
  words: string[];
  /** The words joined: "upperarm", "hand", "handthumb". */
  base: string;
  /** The last number in the name (a finger segment's 1, 2, 3), if any. */
  number: number | null;
  helper: boolean;
}

const SHORT_SIDE_BODY = /^(l|r)(hand|wrist|palm|foot|ankle|heel|toe|toes|arm|forearm|upperarm|lowerarm|shoulder|clavicle|leg|upleg|thigh|calf|shin|knee|eye)$/;

function parseName(raw: string): Parsed {
  // NFKC turns full-width letters into plain ones, so MMD's 足ＩＫ reads as an IK bone.
  let name = (raw.normalize("NFKC").split(/[:|]/).pop() ?? raw).trim();
  let side: Side | null = /左/.test(name) ? "left" : /右/.test(name) ? "right" : null;
  name = name.replace(/[左右]/g, " ");
  // Daz and Genesis put the side in front, in lower case: lShldrBend, rHand.
  const camel = name.match(/^([lr])([A-Z].*)$/);
  if (camel) {
    side = camel[1] === "l" ? "left" : "right";
    name = camel[2];
  }
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z])(\d)/g, "$1 $2")
    .replace(/(\d)([A-Za-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9぀-ヿ一-龯]+/)
    .filter(Boolean);
  let number: number | null = null;
  let nonDeform = false;
  const kept: string[] = [];
  for (const word of words) {
    if (word === "l" || word === "left") side = side ?? "left";
    else if (word === "r" || word === "right") side = side ?? "right";
    else if (/^\d+$/.test(word)) number = Number(word);
    else if (NON_DEFORM.has(word)) nonDeform = true;
    else if (word.startsWith("left") && word.length > 4) { side = side ?? "left"; kept.push(word.slice(4)); }
    else if (word.startsWith("right") && word.length > 5) { side = side ?? "right"; kept.push(word.slice(5)); }
    else if (SHORT_SIDE_BODY.test(word)) {
      const m = word.match(SHORT_SIDE_BODY)!;
      side = side ?? (m[1] === "l" ? "left" : "right");
      kept.push(m[2]);
    }
    else if (!NOISE.has(word)) kept.push(word);
  }
  const base = kept.join("");
  return { side, words: kept, base, number, helper: nonDeform || HELPER.test(base) || kept.some((w) => HELPER.test(w)) };
}

const FINGER_WORDS: Record<Finger, RegExp> = {
  Thumb: /^thumb|親指/,
  Index: /^index|^point|^fore(?!arm)|人指|人差/,
  Middle: /^middle|^mid$|中指/,
  Ring: /^ring|薬指/,
  Little: /^pinky|^pinkie|^little|^small|小指/,
};

// ---------------------------------------------------------------------------------------------------------
// The skeleton as a tree with world positions.

export interface Rig {
  nodes: Node[];
  index: Map<Node, number>;
  parent: (number | null)[];
  children: number[][];
  world: Mat4[];
  joints: Set<number>;
  /** The joints that move any skin. */
  weighted: Set<number>;
  parsed: Parsed[];
}

function position(m: Mat4): Vec3 {
  return [m[12], m[13], m[14]];
}
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: Vec3): Vec3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

export function buildRig(doc: Document, everyNode = false): Rig {
  const nodes = doc.getRoot().listNodes();
  const index = new Map(nodes.map((n, i) => [n, i] as const));
  const parent = nodes.map((n) => {
    const p = n.getParentNode();
    return p ? index.get(p) ?? null : null;
  });
  const children: number[][] = nodes.map(() => []);
  parent.forEach((p, i) => { if (p !== null) children[p].push(i); });
  const world = nodes.map((n) => fromArray(n.getWorldMatrix()));
  const joints = new Set<number>();
  for (const skin of doc.getRoot().listSkins()) for (const j of skin.listJoints()) { const i = index.get(j); if (i !== undefined) joints.add(i); }
  // An animation with no character has no skin to name its joints: every node that holds no mesh may be one.
  if (everyNode) nodes.forEach((n, i) => { if (!n.getMesh() && !n.getCamera()) joints.add(i); });
  const weighted = new Set<number>();
  for (const node of nodes) {
    const skin = node.getSkin();
    const mesh = node.getMesh();
    if (!skin || !mesh) continue;
    const skinJoints = skin.listJoints().map((j) => index.get(j));
    for (const prim of mesh.listPrimitives()) {
      for (let set = 0; set < 4; set++) {
        const j = prim.getAttribute(`JOINTS_${set}`), w = prim.getAttribute(`WEIGHTS_${set}`);
        if (!j || !w) continue;
        const je: number[] = [], we: number[] = [];
        for (let v = 0; v < j.getCount(); v++) {
          j.getElement(v, je);
          w.getElement(v, we);
          for (let k = 0; k < je.length; k++) {
            const node = skinJoints[je[k]];
            if (we[k] > 0.01 && node !== undefined) weighted.add(node);
          }
        }
      }
    }
  }
  return { nodes, index, parent, children, world, joints, weighted, parsed: nodes.map((n) => parseName(n.getName() || "")) };
}

export function ancestors(rig: Rig, i: number): number[] {
  const out: number[] = [];
  for (let p = rig.parent[i]; p !== null; p = rig.parent[p]) out.push(p);
  return out;
}
function isAncestor(rig: Rig, a: number, b: number): boolean {
  for (let p = rig.parent[b]; p !== null; p = rig.parent[p]) if (p === a) return true;
  return false;
}
function lca(rig: Rig, list: number[]): number | null {
  if (!list.length) return null;
  const chain = [list[0], ...ancestors(rig, list[0])];
  for (const candidate of chain) if (list.every((i) => i === candidate || isAncestor(rig, candidate, i))) return candidate;
  return null;
}
/** The nodes from `from` (excluded) down to `to` (included). */
function pathDown(rig: Rig, from: number, to: number): number[] {
  const out: number[] = [];
  for (let i: number | null = to; i !== null && i !== from; i = rig.parent[i]) out.unshift(i);
  return out;
}
export function subtree(rig: Rig, i: number): number[] {
  const out = [i];
  for (let k = 0; k < out.length; k++) out.push(...rig.children[out[k]]);
  return out;
}
export const pos = (rig: Rig, i: number) => position(rig.world[i]);

// ---------------------------------------------------------------------------------------------------------
// MAP

export type HumanMap = Map<string, number>;

/** The VRM map a VRM opened here carried, when it is whole. */
function mapFromExtras(rig: Rig): HumanMap | null {
  const map: HumanMap = new Map();
  rig.nodes.forEach((node, i) => {
    const bone = (node.getExtras() as Json | null)?.humanBone;
    if (typeof bone === "string" && HUMAN_BONES.includes(bone) && !map.has(bone)) map.set(bone, i);
  });
  return REQUIRED_1.every((b) => map.has(b)) ? map : null;
}

/** The joints whose name is one of `bases` (and on `side`), ranked so real skeletal deform bones come before
 *  IK/ORG/MCH helper bones and shallow root-attached targets (which lack the upper+lower limb chain above them). */
function byName(rig: Rig, bases: string[], side: Side | null, minDepth = 2): number[] {
  const hasWeights = rig.weighted.size > 0;
  const depth = (i: number) => ancestors(rig, i).length;
  const score = (i: number) => {
    let s = 0;
    if (!rig.parsed[i].helper) s += 1000;
    if (hasWeights && rig.weighted.has(i)) s += 200;
    if (depth(i) >= minDepth) s += 100;
    // Prefer an exact primary synonym over secondary ones (e.g. "foot" over "heel"), and shallower within the same tier.
    const idx = bases.indexOf(rig.parsed[i].base);
    s -= (idx >= 0 ? idx : bases.length) * 10;
    s -= depth(i) * 0.1;
    return s;
  };
  return [...rig.joints]
    .filter((i) => bases.includes(rig.parsed[i].base) && (side === null ? true : rig.parsed[i].side === side))
    .sort((a, b) => score(b) - score(a));
}

interface Ends { head: number; hand: Record<Side, number>; foot: Record<Side, number> }

function endsCandidatesByName(rig: Rig): Ends[] {
  const heads = byName(rig, ["head", "頭", "skull", "cranium"], null, 2).slice(0, 3);
  const leftHands = byName(rig, ["hand", "wrist", "手首", "palm"], "left", 3).slice(0, 3);
  const rightHands = byName(rig, ["hand", "wrist", "手首", "palm"], "right", 3).slice(0, 3);
  const leftFeet = byName(rig, ["foot", "ankle", "足首", "heel"], "left", 3).slice(0, 3);
  const rightFeet = byName(rig, ["foot", "ankle", "足首", "heel"], "right", 3).slice(0, 3);
  if (!heads.length || !leftHands.length || !rightHands.length || !leftFeet.length || !rightFeet.length) return [];
  const out: Ends[] = [];
  for (const head of heads) {
    for (const lh of leftHands) {
      for (const rh of rightHands) {
        for (const lf of leftFeet) {
          for (const rf of rightFeet) {
            out.push({ head, hand: { left: lh, right: rh }, foot: { left: lf, right: rf } });
          }
        }
      }
    }
  }
  return out;
}

/**
 * The head, hands and feet from the skeleton's shape, for rigs whose names say nothing (joint_1, Bone.004):
 * the hands are its two most lateral joints (back up from a fingertip to the joint the fingers branch from),
 * the feet its lowest joint on each side (back up to the ankle), the head its highest (back down from the top
 * of the skull). Helper/IK/root bones are set aside when enough real deform joints exist, so a floor IK target
 * at y = 0 is never mistaken for an ankle. Sides follow the names when they give them, else glTF's convention
 * (the character faces +Z, so its left is +X), corrected by the toes when they point the other way.
 */
function endsByShape(rig: Rig): Ends | null {
  const all = [...rig.joints];
  const nonHelper = all.filter((i) => !rig.parsed[i].helper);
  const weightedDeform = nonHelper.filter((i) => rig.weighted.has(i));
  const joints = weightedDeform.length >= 8 ? weightedDeform : nonHelper.length >= 8 ? nonHelper : all;
  if (joints.length < 8) return null;
  const jointSet = new Set(joints);
  const p = (i: number) => pos(rig, i);
  const ys = joints.map((i) => p(i)[1]);
  const top = Math.max(...ys), bottom = Math.min(...ys), height = top - bottom;
  if (!(height > 0)) return null;
  const xs = joints.map((i) => p(i)[0]), zs = joints.map((i) => p(i)[2]);
  const lateral = Math.max(...xs) - Math.min(...xs) >= Math.max(...zs) - Math.min(...zs) ? 0 : 2;
  const center = (Math.max(...joints.map((i) => p(i)[lateral])) + Math.min(...joints.map((i) => p(i)[lateral]))) / 2;

  const extremeHand = (sign: 1 | -1) => joints.reduce((best, i) => (sign * p(i)[lateral] > sign * p(best)[lateral] ? i : best));
  const handFrom = (tip: number, other: number) => {
    let i = tip;
    for (let step = 0; step < 4; step++) {
      const up = rig.parent[i];
      if (up === null || !rig.joints.has(up)) break;
      if (rig.children[up].filter((c) => jointSet.has(c)).length >= 2 && !subtree(rig, up).includes(other)) return up;
      i = up;
    }
    return tip;
  };
  const tipA = extremeHand(1), tipB = extremeHand(-1);
  const handA = handFrom(tipA, tipB), handB = handFrom(tipB, tipA);

  const ankle = (sign: 1 | -1) => {
    const low = joints.filter((i) => sign * (p(i)[lateral] - center) > 0 && p(i)[1] < bottom + height * 0.35);
    if (!low.length) return null;
    // Prefer bones with a real leg chain above them (depth >= 2) over a root/floor helper sitting at y = 0.
    const chained = low.filter((i) => ancestors(rig, i).length >= 2);
    const pool = chained.length ? chained : low;
    let i = pool.reduce((best, j) => (p(j)[1] < p(best)[1] ? j : best));
    const lowest = i;
    for (let up = rig.parent[i]; up !== null && rig.joints.has(up) && p(up)[1] < bottom + height * 0.15 && ancestors(rig, up).length >= 2; up = rig.parent[up]) i = up;
    return { foot: i, toe: i !== lowest ? lowest : null };
  };
  const footA = ankle(1), footB = ankle(-1);
  if (!footA || !footB) return null;

  // The head: the last joint that moves skin on the way from where the arms branch up to the top of the
  // skeleton (a bone past it, such as a head-top marker, moves nothing); the joints before it are the neck.
  const highest = joints.reduce((best, i) => (p(i)[1] > p(best)[1] ? i : best));
  const arms = lca(rig, [handA, handB]);
  if (arms === null || !isAncestor(rig, arms, highest)) return null;
  const neckAndHead = pathDown(rig, arms, highest).filter((i) => rig.joints.has(i));
  while (neckAndHead.length > 1 && !rig.weighted.has(neckAndHead[neckAndHead.length - 1])) neckAndHead.pop();
  const head = neckAndHead[neckAndHead.length - 1];

  // Which side is the character's left: the names, when they say; else +X (glTF faces +Z), turned round when
  // the toes point to -Z.
  const named = rig.parsed[handA].side ?? rig.parsed[footA.foot].side;
  let aIsLeft: boolean;
  if (named) aIsLeft = named === "left";
  else {
    let forward: Vec3 = [0, 0, 1];
    const toe = footA.toe ?? footB.toe;
    if (toe !== null) {
      const d = sub(p(toe), p(toe === footA.toe ? footA.foot : footB.foot));
      if (Math.hypot(d[0], d[2]) > 1e-6) forward = norm([d[0], 0, d[2]]);
    }
    const left = cross([0, 1, 0], forward); // the character's left, for one facing `forward`
    aIsLeft = left[lateral] > 0;
  }
  return {
    head,
    hand: aIsLeft ? { left: handA, right: handB } : { left: handB, right: handA },
    foot: aIsLeft ? { left: footA.foot, right: footB.foot } : { left: footB.foot, right: footA.foot },
  };
}

/** The segments of a chain, without twist and helper bones (they stay in the file, unmapped), unless that
 *  leaves fewer than `need` (a neck made only of "NeckTwist" bones is still the neck). */
function segments(rig: Rig, chain: number[], need = 1): number[] {
  const kept = chain.filter((i) => !rig.parsed[i].helper);
  return kept.length >= need ? kept : chain;
}

function mapFromEnds(rig: Rig, ends: Ends): { map: HumanMap; problem: string | null } {
  const map: HumanMap = new Map();
  const hips = lca(rig, [ends.foot.left, ends.foot.right, ends.head]);
  if (hips === null) return { map, problem: "its legs and head do not meet in one skeleton" };
  const arms = lca(rig, [ends.hand.left, ends.hand.right]);
  if (arms === null || arms === hips || !isAncestor(rig, hips, arms) || !(isAncestor(rig, arms, ends.head))) {
    return { map, problem: "its arms do not branch from its spine" };
  }
  map.set("hips", hips);
  map.set("head", ends.head);

  // Spine: hips up to where the arms branch; neck: from there up to the head.
  const torso = segments(rig, pathDown(rig, hips, arms));
  const neck = segments(rig, pathDown(rig, arms, ends.head).slice(0, -1));
  if (!torso.length) return { map, problem: "it has no spine bone between its hips and chest" };
  map.set("spine", torso[0]);
  if (torso.length === 2) map.set("chest", torso[1]);
  if (torso.length >= 3) {
    map.set("chest", torso[torso.length - 2]);
    map.set("upperChest", torso[torso.length - 1]);
  }
  if (neck.length) map.set("neck", neck[0]);

  for (const side of SIDES) {
    const S = side;
    const leg = segments(rig, pathDown(rig, hips, ends.foot[side]).slice(0, -1), 2);
    if (leg.length < 2) return { map, problem: `its ${side} leg has fewer than two bones above the foot` };
    map.set(`${S}UpperLeg`, leg[leg.length - 2]);
    map.set(`${S}LowerLeg`, leg[leg.length - 1]);
    map.set(`${S}Foot`, ends.foot[side]);
    const arm = segments(rig, pathDown(rig, arms, ends.hand[side]).slice(0, -1), 2);
    if (arm.length < 2) return { map, problem: `its ${side} arm has fewer than two bones above the hand` };
    map.set(`${S}UpperArm`, arm[arm.length - 2]);
    map.set(`${S}LowerArm`, arm[arm.length - 1]);
    if (arm.length >= 3) map.set(`${S}Shoulder`, arm[arm.length - 3]);
    map.set(`${S}Hand`, ends.hand[side]);

    // Toes: a joint under the foot named as one.
    const toes = subtree(rig, ends.foot[side]).slice(1).filter((i) => rig.joints.has(i) && /^(toe|toes|toebase|ball|つま先)/.test(rig.parsed[i].base) && !rig.parsed[i].helper);
    if (toes.length) map.set(`${S}Toes`, toes.sort((a, b) => ancestors(rig, a).length - ancestors(rig, b).length)[0]);

    // Fingers: under the hand, three joints in a row named for one finger.
    const underHand = subtree(rig, ends.hand[side]).slice(1).filter((i) => rig.joints.has(i));
    for (const finger of FINGERS) {
      const named = underHand.filter((i) => {
        const { words, base, helper } = rig.parsed[i];
        return !helper && !/metacarpal|carpal|palm/.test(base) && words.some((w) => FINGER_WORDS[finger].test(w));
      });
      if (!named.length) continue;
      named.sort((a, b) => ancestors(rig, a).length - ancestors(rig, b).length);
      const chain = [named[0]];
      while (chain.length < 3) {
        const next = named.find((i) => rig.parent[i] === chain[chain.length - 1]);
        if (next === undefined) break;
        chain.push(next);
      }
      if (chain.length === 3) FINGER_PARTS[finger].forEach((part, k) => map.set(`${S}${finger}${part}`, chain[k]));
    }
  }

  // Eyes and jaw: joints under the head named as them.
  const underHead = subtree(rig, ends.head).slice(1).filter((i) => rig.joints.has(i));
  for (const side of SIDES) {
    const eye = underHead.find((i) => rig.parsed[i].base === "eye" && rig.parsed[i].side === side);
    if (eye !== undefined) map.set(`${side}Eye`, eye);
  }
  const jaw = underHead.find((i) => rig.parsed[i].base === "jaw" || rig.parsed[i].base === "あご");
  if (jaw !== undefined) map.set("jaw", jaw);
  return { map, problem: null };
}

/** Each mapped bone's nearest mapped ancestor must be the one VRM names as its parent, and no node twice. */
function mapIsWhole(rig: Rig, map: HumanMap): boolean {
  const nodes = [...map.values()];
  if (new Set(nodes).size !== nodes.length) return false;
  const under = (child: string, parent: string) => !map.has(child) || !map.has(parent) || isAncestor(rig, map.get(parent)!, map.get(child)!);
  const pairs: Array<[string, string]> = [["spine", "hips"], ["head", "spine"]];
  for (const s of SIDES) {
    pairs.push([`${s}UpperLeg`, "hips"], [`${s}LowerLeg`, `${s}UpperLeg`], [`${s}Foot`, `${s}LowerLeg`], [`${s}UpperArm`, "spine"], [`${s}LowerArm`, `${s}UpperArm`], [`${s}Hand`, `${s}LowerArm`]);
  }
  return pairs.every(([c, p]) => under(c, p));
}

export function mapHumanoid(rig: Rig): { map: HumanMap; byNames: boolean } {
  const kept = mapFromExtras(rig);
  if (kept && mapIsWhole(rig, kept)) return { map: kept, byNames: true };
  let problem: string | null = null;
  for (const named of endsCandidatesByName(rig)) {
    const { map, problem: p } = mapFromEnds(rig, named);
    if (!p && mapIsWhole(rig, map)) return { map, byNames: true };
    problem = problem ?? p;
  }
  const shaped = endsByShape(rig);
  if (shaped) {
    const { map, problem: p } = mapFromEnds(rig, shaped);
    if (!p && mapIsWhole(rig, map)) return { map, byNames: false };
    problem = problem ?? p;
  }
  throw new VrmWriteError(
    `This skeleton could not be matched to a humanoid (${problem ?? "no head, two hands and two feet were found"}). A VRM needs a two-armed, two-legged humanoid rig. Click Re-rig for VRM now to build a standard humanoid skeleton in your browser, or have a 3D artist fix the rig below.`,
  );
}

// ---------------------------------------------------------------------------------------------------------
// FACE, T-POSE, NORMALIZE

/** Rotation taking unit vector a onto unit vector b. */
function rotationBetween(a: Vec3, b: Vec3): Mat4 {
  const c = dot(a, b);
  const axis = cross(a, b);
  const s = len(axis);
  const m = identity();
  if (s < 1e-9) {
    if (c > 0) return m;
    // Opposite: half a turn about any axis perpendicular to a.
    const p = Math.abs(a[0]) < 0.9 ? norm(cross(a, [1, 0, 0])) : norm(cross(a, [0, 1, 0]));
    const [x, y, z] = p;
    m[0] = 2 * x * x - 1; m[1] = 2 * x * y; m[2] = 2 * x * z;
    m[4] = 2 * x * y; m[5] = 2 * y * y - 1; m[6] = 2 * y * z;
    m[8] = 2 * x * z; m[9] = 2 * y * z; m[10] = 2 * z * z - 1;
    return m;
  }
  const [x, y, z] = [axis[0] / s, axis[1] / s, axis[2] / s];
  const t = 1 - c;
  m[0] = t * x * x + c; m[1] = t * x * y + s * z; m[2] = t * x * z - s * y;
  m[4] = t * x * y - s * z; m[5] = t * y * y + c; m[6] = t * y * z + s * x;
  m[8] = t * x * z + s * y; m[9] = t * y * z - s * x; m[10] = t * z * z + c;
  return m;
}

/**
 * The helpers of the limb `bone` that runs to `toward`: every bone beside it (the same parent) that sits on that
 * segment. Aimed, the limb turns them (and their subtrees) with it. Rigs hang helpers of a limb there rather than under
 * it: VRoid's aim and roll bones and the sleeve bones they carry (J_Aim_L_TopsUpperArm beside J_Bip_L_UpperArm),
 * Unreal's corrective roots. Built around the same joint, they skin the same limb, so they follow it: left behind,
 * a sleeve stays out sideways when the arm is lowered. A bone off the segment (the other leg, the spine, a
 * neighbouring finger) is not one of them.
 */
export function limbHelpers(rig: Rig, bone: number, toward: number): number[] {
  const parent = rig.parent[bone];
  if (parent === null) return [];
  const from = pos(rig, bone);
  const d = sub(pos(rig, toward), from);
  const length = len(d);
  if (length < 1e-9) return [];
  return rig.children[parent].filter((sibling) => {
    if (sibling === bone) return false;
    const offset = sub(pos(rig, sibling), from);
    const t = dot(offset, d) / (length * length);
    return t >= -0.05 && t <= 1 && len(sub(offset, [d[0] * t, d[1] * t, d[2] * t])) <= 0.1 * length;
  });
}

/** Turn `bone` (and the bones that turn with it) about its joint so that the direction to `toward` becomes `target`. Returns degrees turned. */
export function aim(rig: Rig, bone: number, toward: number, target: Vec3): number {
  const from = pos(rig, bone);
  const d = sub(pos(rig, toward), from);
  if (len(d) < 1e-9) return 0;
  const dir = norm(d);
  const degrees = (Math.acos(Math.max(-1, Math.min(1, dot(dir, target)))) * 180) / Math.PI;
  if (degrees < 1) return 0;
  const turn = multiply(multiply(translation(from), rotationBetween(dir, target)), translation([-from[0], -from[1], -from[2]]));
  for (const i of [bone, ...limbHelpers(rig, bone, toward)].flatMap((root) => subtree(rig, root))) rig.world[i] = multiply(turn, rig.world[i]);
  return degrees;
}

/**
 * FACE and T-POSE, on the rig's world matrices: refuses a skeleton that is not an upright humanoid, turns it to
 * face +Z, brings it to metres, and aims the arms level along the character's sides and the legs straight down
 * (with `fingers`, also the fingers along the arms and each thumb 45° forward, as the VRM T-pose defines
 * them: the rest an animation is measured from, so a hand closes on any avatar as far as it closed on the source;
 * the spine keeps its own curve, as avatars' spines do). Says in `notes` what it changed; returns the feet's height before it
 * and `place`, the scale and turn every node was given before the limbs were aimed (the hips keep it alone).
 */
export function placeHumanoid(rig: Rig, map: HumanMap, notes: string[], fingers = false): { feetY: number; place: Mat4 } {
  const at = (bone: string) => pos(rig, map.get(bone)!);
  const up: Vec3 = [0, 1, 0];
  let standUp: Mat4 = identity();
  // An upright humanoid's shoulders stand above its hips; a four-legged animal's run along the ground while its legs
  // drop downward (perpendicular). A Z-up or rotated humanoid has its legs and spine collinear along the same axis:
  // stand it upright to Y-up before turning it to face +Z.
  let shoulders = sub(at("leftUpperArm").map((v, k) => (v + at("rightUpperArm")[k]) / 2) as Vec3, at("hips"));
  let lean = (Math.acos(Math.max(-1, Math.min(1, shoulders[1] / (len(shoulders) || 1)))) * 180) / Math.PI;
  if (lean > 45 || at("head")[1] <= at("hips")[1]) {
    const feetMid = at("leftFoot").map((v, k) => (v + at("rightFoot")[k]) / 2) as Vec3;
    const legs = sub(at("hips"), feetMid);
    if (len(shoulders) > 1e-6 && len(legs) > 1e-6 && dot(norm(shoulders), norm(legs)) > 0.65) {
      const u = norm(shoulders);
      const ax = Math.abs(u[0]), ay = Math.abs(u[1]), az = Math.abs(u[2]);
      if (az >= ax && az >= ay) standUp = rotationAxis("X", u[2] > 0 ? -90 : 90);
      else if (ax >= ay && ax >= az) standUp = rotationAxis("Z", u[0] > 0 ? 90 : -90);
      else if (u[1] < 0) standUp = rotationAxis("X", 180);
      for (let i = 0; i < rig.world.length; i++) rig.world[i] = multiply(standUp, rig.world[i]);
      shoulders = sub(at("leftUpperArm").map((v, k) => (v + at("rightUpperArm")[k]) / 2) as Vec3, at("hips"));
      lean = (Math.acos(Math.max(-1, Math.min(1, shoulders[1] / (len(shoulders) || 1)))) * 180) / Math.PI;
      notes.push("The skeleton arrived lying flat (Z-up or rotated), so it was stood upright to Y-up for VRM.");
    }
  }
  if (lean > 45 || at("head")[1] <= at("hips")[1]) {
    throw new VrmWriteError("This skeleton is not an upright humanoid: its spine runs along the ground, as a four-legged animal's does (or a character lying down). VRM avatars are two-legged characters standing upright, Y up: stand the character up in its T-pose and export it again.");
  }
  const left = [0, 1, 2].map((k) => at("leftUpperLeg")[k] - at("rightUpperLeg")[k] + at("leftUpperArm")[k] - at("rightUpperArm")[k]) as Vec3;
  const forward = cross([left[0], 0, left[2]], up);
  let turn = Math.round(((Math.atan2(-forward[0], forward[2]) * 180) / Math.PI) / 90) * 90;
  turn = ((turn % 360) + 360) % 360;

  // Units: a figure that stands taller than 30 m was made in centimetres (or millimetres).
  const feetY = Math.min(at("leftFoot")[1], at("rightFoot")[1]);
  const estimate = (at("head")[1] - feetY) * 1.15;
  let scale = 1;
  if (estimate > 300) scale = 0.001;
  else if (estimate > 30) scale = 0.01;
  else if (estimate > 0 && estimate < 0.05) scale = 100;
  if (scale !== 1) notes.push(`The skeleton was ${scale < 1 ? (scale === 0.01 ? "in centimetres" : "in millimetres") : "a hundred times too small"}: the avatar was scaled to metres, as VRM requires.`);

  const align = multiply(scaling(scale), rotationAxis("Y", turn));
  for (let i = 0; i < rig.world.length; i++) rig.world[i] = multiply(align, rig.world[i]);
  const place = multiply(align, standUp);
  if (turn) notes.push(`It faced ${turn === 180 ? "backwards" : "sideways"}, so it was turned to face forward.`);

  // T-pose: arms level along the character's own side, legs straight down.
  let raised = 0;
  for (const side of SIDES) {
    const out: Vec3 = side === "left" ? [1, 0, 0] : [-1, 0, 0];
    raised = Math.max(raised, aim(rig, map.get(`${side}UpperArm`)!, map.get(`${side}LowerArm`)!, out));
    aim(rig, map.get(`${side}LowerArm`)!, map.get(`${side}Hand`)!, out);
    const middle = map.get(`${side}MiddleProximal`);
    if (middle !== undefined) aim(rig, map.get(`${side}Hand`)!, middle, out);
    aim(rig, map.get(`${side}UpperLeg`)!, map.get(`${side}LowerLeg`)!, [0, -1, 0]);
    aim(rig, map.get(`${side}LowerLeg`)!, map.get(`${side}Foot`)!, [0, -1, 0]);
  }
  if (raised > 5) notes.push(`Its arms rested ${Math.round(raised)}° from level, so the avatar was posed in a T-pose, the rest pose VRM apps expect.`);
  if (fingers) {
    for (const side of SIDES) {
      const out: Vec3 = side === "left" ? [1, 0, 0] : [-1, 0, 0];
      for (const finger of FINGERS) {
        const along: Vec3 = finger === "Thumb" ? norm([out[0], 0, 1]) : out;
        const parts = FINGER_PARTS[finger].map((part) => map.get(`${side}${finger}${part}`)).filter((i): i is number => i !== undefined);
        for (let k = 0; k + 1 < parts.length; k++) aim(rig, parts[k], parts[k + 1], along);
      }
    }
  }
  return { feetY, place };
}

// ---------------------------------------------------------------------------------------------------------
// Vertex baking

type Bake = (m: Mat4) => void;

function floats(accessor: Accessor): { data: Float32Array<ArrayBuffer>; size: number } {
  const size = accessor.getElementSize();
  const count = accessor.getCount();
  const data = new Float32Array(count * size);
  const el: number[] = [];
  for (let i = 0; i < count; i++) {
    accessor.getElement(i, el);
    for (let k = 0; k < size; k++) data[i * size + k] = el[k];
  }
  return { data, size };
}

function newAccessor(doc: Document, like: Accessor, data: Float32Array<ArrayBuffer>): Accessor {
  return doc
    .createAccessor(like.getName())
    .setType(like.getType())
    .setArray(data)
    .setBuffer(like.getBuffer() ?? doc.getRoot().listBuffers()[0] ?? doc.createBuffer());
}

/** Linear part of m as a row-major 3x3 acting on columns: out[r] = sum_c L[r*3+c] * v[c]. */
function linear(m: Mat4): number[] {
  return [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]];
}

/**
 * Bake a skinned primitive: every vertex posed by its own skin (sum of weight x world x inverse bind), into the
 * space where the skeleton has no rotation, so the new inverse bind matrices are plain translations.
 */
export function bakeSkinned(doc: Document, prim: Primitive, jointMatrices: Mat4[]): number {
  const joints: Array<{ j: Accessor; w: Accessor; set: number }> = [];
  for (let set = 0; set < 4; set++) {
    const j = prim.getAttribute(`JOINTS_${set}`), w = prim.getAttribute(`WEIGHTS_${set}`);
    if (j && w) joints.push({ j, w, set });
  }
  const position = prim.getAttribute("POSITION");
  if (!position) return 0;
  const count = position.getCount();
  // One blended matrix per vertex (12 numbers: the 3x4 affine part).
  const blended = new Float64Array(count * 12);
  const je: number[] = [], we: number[] = [];
  for (let v = 0; v < count; v++) {
    let total = 0;
    const o = v * 12;
    for (const { j, w } of joints) {
      j.getElement(v, je);
      w.getElement(v, we);
      for (let k = 0; k < je.length; k++) {
        const weight = we[k];
        if (!weight) continue;
        const m = jointMatrices[je[k]];
        if (!m) continue;
        total += weight;
        blended[o] += weight * m[0]; blended[o + 1] += weight * m[1]; blended[o + 2] += weight * m[2];
        blended[o + 3] += weight * m[4]; blended[o + 4] += weight * m[5]; blended[o + 5] += weight * m[6];
        blended[o + 6] += weight * m[8]; blended[o + 7] += weight * m[9]; blended[o + 8] += weight * m[10];
        blended[o + 9] += weight * m[12]; blended[o + 10] += weight * m[13]; blended[o + 11] += weight * m[14];
      }
    }
    if (total > 1e-8 && Math.abs(total - 1) > 1e-6) for (let k = 0; k < 12; k++) blended[o + k] /= total;
    if (total <= 1e-8) {
      const m = jointMatrices[0] ?? identity();
      blended.set([m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10], m[12], m[13], m[14]], o);
    }
  }
  // Weights summing to exactly one per vertex, as glTF requires: a compressed file (Draco, quantized weights)
  // decodes to sums a little off, which VRM readers and validators reject.
  const weightSets = joints.map(({ w }) => floats(w));
  for (let v = 0; v < count; v++) {
    let total = 0;
    for (const { data, size } of weightSets) for (let k = 0; k < size; k++) total += data[v * size + k];
    if (total > 1e-8) {
      for (const { data, size } of weightSets) for (let k = 0; k < size; k++) data[v * size + k] /= total;
    } else if (weightSets[0]) {
      weightSets[0].data[v * weightSets[0].size] = 1;
    }
  }
  joints.forEach(({ w, set }, k) => prim.setAttribute(`WEIGHTS_${set}`, newAccessor(doc, w, weightSets[k].data).setNormalized(false)));
  const point = (data: Float32Array, v: number, withTranslation: boolean, size: number, normalize: boolean) => {
    const o = v * 12, d = v * size;
    const x = data[d], y = data[d + 1], z = data[d + 2];
    let nx = blended[o] * x + blended[o + 3] * y + blended[o + 6] * z;
    let ny = blended[o + 1] * x + blended[o + 4] * y + blended[o + 7] * z;
    let nz = blended[o + 2] * x + blended[o + 5] * y + blended[o + 8] * z;
    if (withTranslation) { nx += blended[o + 9]; ny += blended[o + 10]; nz += blended[o + 11]; }
    if (normalize) { const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l; }
    data[d] = nx; data[d + 1] = ny; data[d + 2] = nz;
  };
  const bakeAttribute = (owner: Primitive | PrimitiveTarget, semantic: string, withTranslation: boolean, normalize: boolean) => {
    const accessor = owner.getAttribute(semantic);
    if (!accessor) return;
    const { data, size } = floats(accessor);
    for (let v = 0; v < count; v++) point(data, v, withTranslation, size, normalize);
    owner.setAttribute(semantic, newAccessor(doc, accessor, data));
  };
  bakeAttribute(prim, "POSITION", true, false);
  bakeAttribute(prim, "NORMAL", false, true);
  bakeAttribute(prim, "TANGENT", false, true);
  for (const target of prim.listTargets()) {
    bakeAttribute(target, "POSITION", false, false);
    bakeAttribute(target, "NORMAL", false, false);
    bakeAttribute(target, "TANGENT", false, false);
  }
  return count;
}

/** Bake a rigid primitive by one matrix (its node's world, less the node's new position). */
export function bakeRigid(doc: Document, prim: Primitive, m: Mat4): void {
  const normals = normalMatrix(m);
  const apply = (owner: Primitive | PrimitiveTarget, semantic: string, kind: "point" | "vector" | "normal") => {
    const accessor = owner.getAttribute(semantic);
    if (!accessor) return;
    const { data, size } = floats(accessor);
    const L = kind === "normal" && normals ? normals : linear(m);
    for (let d = 0; d < data.length; d += size) {
      const x = data[d], y = data[d + 1], z = data[d + 2];
      let nx = L[0] * x + L[1] * y + L[2] * z, ny = L[3] * x + L[4] * y + L[5] * z, nz = L[6] * x + L[7] * y + L[8] * z;
      if (kind === "point") { nx += m[12]; ny += m[13]; nz += m[14]; }
      if (kind === "normal" && owner === prim) { const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l; }
      data[d] = nx; data[d + 1] = ny; data[d + 2] = nz;
    }
    owner.setAttribute(semantic, newAccessor(doc, accessor, data));
  };
  apply(prim, "POSITION", "point");
  apply(prim, "NORMAL", "normal");
  apply(prim, "TANGENT", "vector");
  for (const target of prim.listTargets()) {
    apply(target, "POSITION", "vector");
    apply(target, "NORMAL", "normal");
    apply(target, "TANGENT", "vector");
  }
  // A mirroring matrix turns every triangle inside out: wind them the other way.
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
  const indices = prim.getIndices();
  if (det < 0 && indices && prim.getMode() === 4) {
    const array = indices.getArray();
    if (array) {
      const copy = array.slice();
      for (let t = 0; t + 2 < copy.length; t += 3) { const a = copy[t + 1]; copy[t + 1] = copy[t + 2]; copy[t + 2] = a; }
      prim.setIndices(doc.createAccessor().setType("SCALAR").setArray(copy).setBuffer(indices.getBuffer()));
    }
  }
}

/** Apply a final pure transform (offset and turn) to baked positions, normals and tangents. */
function transformAll(prims: Primitive[], m: Mat4): void {
  const L = linear(m);
  for (const prim of prims) {
    const owners: Array<Primitive | PrimitiveTarget> = [prim, ...prim.listTargets()];
    for (const owner of owners) {
      for (const semantic of ["POSITION", "NORMAL", "TANGENT"]) {
        const accessor = owner.getAttribute(semantic);
        if (!accessor) continue;
        const array = accessor.getArray() as Float32Array | null;
        if (!(array instanceof Float32Array)) continue;
        const size = accessor.getElementSize();
        const translate = semantic === "POSITION" && owner === prim;
        for (let d = 0; d < array.length; d += size) {
          const x = array[d], y = array[d + 1], z = array[d + 2];
          array[d] = L[0] * x + L[1] * y + L[2] * z + (translate ? m[12] : 0);
          array[d + 1] = L[3] * x + L[4] * y + L[5] * z + (translate ? m[13] : 0);
          array[d + 2] = L[6] * x + L[7] * y + L[8] * z + (translate ? m[14] : 0);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Expressions

/** VRM 1.0 preset -> the blend shape names that make it, best first (names lower case, letters and digits only). */
const EXPRESSIONS: Array<{ preset: string; names: string[][] }> = [
  { preset: "blink", names: [["fcleyeclose"], ["blink"], ["eyeblink"], ["blinkboth"], ["eyesclosed"], ["eyeclose"], ["まばたき"], ["vrcblink"], ["eyeblinkleft", "eyeblinkright"], ["eyeblinkl", "eyeblinkr"], ["blinkl", "blinkr"]] },
  { preset: "blinkLeft", names: [["fcleyeclosel"], ["eyeblinkleft"], ["blinkleft"], ["blinkl"], ["eyeblinkl"], ["eyeclosel"], ["eyeclosedleft"], ["ウィンク"], ["vrcblinkleft"]] },
  { preset: "blinkRight", names: [["fcleyecloser"], ["eyeblinkright"], ["blinkright"], ["blinkr"], ["eyeblinkr"], ["eyecloser"], ["eyeclosedright"], ["ウィンク右"], ["vrcblinkright"]] },
  { preset: "aa", names: [["fclmtha"], ["a"], ["aa"], ["lipa"], ["visemeaa"], ["vrcvaa"], ["mouthaa"], ["あ"], ["mouthopen"], ["jawopen"]] },
  { preset: "ih", names: [["fclmthi"], ["i"], ["ih"], ["lipi"], ["visemei"], ["vrcvih"], ["mouthih"], ["い"]] },
  { preset: "ou", names: [["fclmthu"], ["u"], ["ou"], ["lipu"], ["visemeu"], ["vrcvou"], ["mouthou"], ["う"], ["mouthpucker"]] },
  { preset: "ee", names: [["fclmthe"], ["e"], ["ee"], ["lipe"], ["visemee"], ["vrcve"], ["moutheh"], ["え"]] },
  { preset: "oh", names: [["fclmtho"], ["o"], ["oh"], ["lipo"], ["visemeo"], ["vrcvoh"], ["mouthoh"], ["お"], ["mouthfunnel"]] },
  { preset: "happy", names: [["fclalljoy"], ["joy"], ["happy"], ["facehappy"], ["smile"], ["笑い"], ["mouthsmileleft", "mouthsmileright"], ["mouthsmile"]] },
  { preset: "angry", names: [["fclallangry"], ["angry"], ["anger"], ["faceangry"], ["怒り"]] },
  { preset: "sad", names: [["fclallsorrow"], ["sorrow"], ["sad"], ["facesad"], ["困る"]] },
  { preset: "relaxed", names: [["fclallfun"], ["fun"], ["relaxed"], ["relax"], ["facerelax"]] },
  { preset: "surprised", names: [["fclallsurprised"], ["surprised"], ["surprise"], ["facesurprise"], ["驚き"]] },
];

/** VRM 1.0 preset -> VRM 0.x preset (surprised has none in 0.x: it is written as a custom group). */
const PRESET_0X: Record<string, string> = {
  neutral: "neutral", aa: "a", ih: "i", ou: "u", ee: "e", oh: "o", blink: "blink", blinkLeft: "blink_l", blinkRight: "blink_r",
  happy: "joy", angry: "angry", sad: "sorrow", relaxed: "fun", lookUp: "lookup", lookDown: "lookdown", lookLeft: "lookleft", lookRight: "lookright",
};

const shapeKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9぀-ヿ一-龯]+/g, "");
/** A blend shape's name as written and without the prefix Blender and Maya put before it ("Face.Fcl_MTH_A"). */
const shapeKeys = (name: string) => [shapeKey(name), shapeKey(name.split(/[.|:]/).pop() ?? name)];

export interface Bind { mesh: Mesh; node: Node; index: number }

export function findExpressions(meshNodes: Array<{ node: Node; mesh: Mesh }>): Map<string, Bind[]> {
  const found = new Map<string, Bind[]>();
  // A VRM opened here keeps its author's own expressions (on the meshes).
  for (const { node, mesh } of meshNodes) {
    const kept = (mesh.getExtras() as Json | null)?.vrmExpressions;
    if (!kept || typeof kept !== "object") continue;
    const targets = mesh.listPrimitives()[0]?.listTargets().length ?? 0;
    for (const [preset, indices] of Object.entries(kept as Record<string, unknown>)) {
      if (!Array.isArray(indices)) continue;
      const binds = indices.filter((i): i is number => typeof i === "number" && i >= 0 && i < targets).map((index) => ({ mesh, node, index }));
      if (binds.length) found.set(preset, [...(found.get(preset) ?? []), ...binds]);
    }
  }
  if (found.size) return found;
  for (const { preset, names } of EXPRESSIONS) {
    const binds: Bind[] = [];
    for (const { node, mesh } of meshNodes) {
      const targetNames = ((mesh.getExtras() as Json | null)?.targetNames as unknown[] | undefined)?.map((n) => shapeKeys(String(n))) ?? [];
      if (!targetNames.length) continue;
      const indexOf = (name: string) => targetNames.findIndex((keys) => keys.includes(name));
      for (const group of names) {
        const indices = group.map(indexOf);
        if (indices.every((i) => i >= 0)) {
          for (const index of indices) binds.push({ mesh, node, index });
          break;
        }
      }
    }
    if (binds.length) found.set(preset, binds);
  }
  return found;
}

/** One mesh per node and one primitive per mesh, so each is baked once, by its own node's transform, and can be
 *  named in an expression (instanced meshes and primitives are cloned). */
export function unshareMeshes(doc: Document): void {
  const root = doc.getRoot();
  const users = new Map<Mesh, number>();
  for (const node of root.listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const seen = users.get(mesh) ?? 0;
    users.set(mesh, seen + 1);
    if (seen > 0) {
      const copy = doc.createMesh(mesh.getName()).setExtras({ ...(mesh.getExtras() as Json) });
      for (const prim of mesh.listPrimitives()) copy.addPrimitive(prim.clone());
      copy.setWeights(mesh.getWeights());
      node.setMesh(copy);
    }
  }
  // Primitives shared between meshes are cloned too: each is baked once, by its own node.
  const seenPrims = new Set<Primitive>();
  for (const mesh of root.listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      if (seenPrims.has(prim)) {
        const copy = prim.clone();
        mesh.removePrimitive(prim);
        mesh.addPrimitive(copy);
        seenPrims.add(copy);
      } else seenPrims.add(prim);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// MToon, the shader VRM apps draw anime characters with (github.com/vrm-c/vrm-specification, VRMC_materials_mtoon 1.0 and
// VRM 0.x's materialProperties for "VRM/MToon")

/** The shadow side as a share of the light side, as a screen shows it: a little darker and a little warmer than grey, so
 *  skin does not turn ashen in it. */
const SHADE = [0.86, 0.78, 0.8] as const;
const TOONY = 0.9;
const SHIFT = -0.1;

const toLinear = (screen: number) => (screen <= 0.04045 ? screen / 12.92 : ((screen + 0.055) / 1.055) ** 2.4);
const onScreen = (light: number) => (light <= 0.0031308 ? light * 12.92 : 1.055 * light ** (1 / 2.4) - 0.055);

interface ToonSource {
  name?: string;
  doubleSided?: boolean;
  alphaMode?: string;
  alphaCutoff?: number;
  pbrMetallicRoughness?: { baseColorFactor?: number[]; baseColorTexture?: { index: number } };
}

/** VRM 1.0: the shader's own words on each material. An app that knows none of them shows the plain colours (unlit). */
function writeToon1(json: Json, version: VrmVersion): void {
  if (version !== "1") return;
  const materials = (json.materials as (ToonSource & Json)[] | undefined) ?? [];
  for (const m of materials) {
    const pbr = m.pbrMetallicRoughness ?? {}, colour = pbr.baseColorFactor ?? [1, 1, 1, 1];
    m.extensions = {
      ...((m.extensions as Json | undefined) ?? {}),
      KHR_materials_unlit: {},
      VRMC_materials_mtoon: {
        specVersion: "1.0",
        transparentWithZWrite: false,
        renderQueueOffsetNumber: 0,
        shadeColorFactor: SHADE.map((s, c) => toLinear(s) * (colour[c] ?? 1)),
        ...(pbr.baseColorTexture ? { shadeMultiplyTexture: { index: pbr.baseColorTexture.index } } : {}),
        shadingShiftFactor: SHIFT,
        shadingToonyFactor: TOONY,
        giEqualizationFactor: 0.9,
        rimLightingMixFactor: 1,
        parametricRimColorFactor: [0, 0, 0],
        outlineWidthMode: "none",
        outlineWidthFactor: 0,
      },
    };
  }
  if (materials.length) json.extensionsUsed = [...new Set([...((json.extensionsUsed as string[] | undefined) ?? []), "KHR_materials_unlit", "VRMC_materials_mtoon"])];
}

/** VRM 0.x: the same in the names of UniVRM's Unity shader. Its colours are as a screen shows them. */
function toon0(m: Json): Json {
  const source = m as ToonSource;
  const pbr = source.pbrMetallicRoughness ?? {}, [r, g, b, a] = pbr.baseColorFactor ?? [1, 1, 1, 1];
  const colour = [onScreen(r), onScreen(g), onScreen(b)];
  const blend = source.alphaMode === "BLEND" ? 2 : source.alphaMode === "MASK" ? 1 : 0;
  const whole = [0, 0, 1, 1];
  return {
    name: typeof source.name === "string" ? source.name : "material",
    shader: "VRM/MToon",
    renderQueue: [2000, 2450, 3000][blend],
    floatProperties: {
      _Cutoff: source.alphaCutoff ?? 0.5, _BumpScale: 1, _ReceiveShadowRate: 1, _ShadingGradeRate: 1, _ShadeShift: SHIFT, _ShadeToony: TOONY,
      _LightColorAttenuation: 0, _IndirectLightIntensity: 0.1, _RimLightingMix: 1, _RimFresnelPower: 1, _RimLift: 0, _OutlineWidth: 0,
      _OutlineScaledMaxDistance: 1, _OutlineLightingMix: 1, _UvAnimScrollX: 0, _UvAnimScrollY: 0, _UvAnimRotation: 0, _MToonVersion: 38,
      _DebugMode: 0, _BlendMode: blend, _OutlineWidthMode: 0, _OutlineColorMode: 0, _CullMode: source.doubleSided ? 0 : 2, _OutlineCullMode: 1,
      _SrcBlend: blend === 2 ? 5 : 1, _DstBlend: blend === 2 ? 10 : 0, _ZWrite: blend === 2 ? 0 : 1, _AlphaToMask: blend === 1 ? 1 : 0,
    },
    vectorProperties: {
      _Color: [...colour, a], _ShadeColor: [...SHADE.map((s, c) => s * colour[c]), 1], _RimColor: [0, 0, 0, 1], _EmissionColor: [0, 0, 0, 1], _OutlineColor: [0, 0, 0, 1],
      _MainTex: whole, _ShadeTexture: whole, _BumpMap: whole, _ReceiveShadowTexture: whole, _ShadingGradeTexture: whole, _RimTexture: whole, _SphereAdd: whole,
      _EmissionMap: whole, _OutlineWidthTexture: whole, _UvAnimMaskTexture: whole,
    },
    textureProperties: pbr.baseColorTexture ? { _MainTex: pbr.baseColorTexture.index, _ShadeTexture: pbr.baseColorTexture.index } : {},
    keywordMap: blend === 1 ? { _ALPHATEST_ON: true } : blend === 2 ? { _ALPHABLEND_ON: true } : {},
    tagMap: { RenderType: ["Opaque", "TransparentCutout", "Transparent"][blend] },
  };
}

// ---------------------------------------------------------------------------------------------------------
// The writer

const TAG = "__almightyVrm";
const MESH_TAG = "__almightyVrmMesh";

export async function writeVrm(doc: Document, options: VrmWriteOptions, image: VrmImageOp): Promise<VrmWriteResult> {
  const root = doc.getRoot();
  const notes: string[] = [];
  doc.setLogger(new Logger(Logger.Verbosity.WARN));
  if (!root.listSkins().length) {
    throw new VrmWriteError("This model has no skeleton yet, so it cannot move as a VRM avatar. Give it one first: Mixamo does that, and so does https://almighty.you/auto-rig, free in the browser.");
  }

  // What VRM readers cannot read: compressed and quantized meshes, WebP/AVIF/KTX2 textures, instancing.
  await doc.transform(dequantize());
  for (const extension of root.listExtensionsUsed()) {
    const name = extension.extensionName;
    if (["KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_mesh_quantization"].includes(name)) extension.dispose();
  }
  let redrawn = 0, dropped = 0;
  for (const texture of root.listTextures()) {
    const type = texture.getMimeType();
    if (type === "image/png" || type === "image/jpeg") continue;
    const portable = await image(texture);
    if (portable) {
      texture.setImage(portable.bytes).setMimeType(portable.mimeType);
      redrawn++;
    } else {
      dropped++;
      texture.dispose();
    }
  }
  for (const extension of root.listExtensionsUsed()) {
    if (["EXT_texture_webp", "EXT_texture_avif", "KHR_texture_basisu", "EXT_mesh_gpu_instancing"].includes(extension.extensionName)) extension.dispose();
  }
  if (options.toon) {
    for (const material of root.listMaterials()) {
      material.setNormalTexture(null).setMetallicRoughnessTexture(null).setOcclusionTexture(null).setMetallicFactor(0).setRoughnessFactor(0.9);
    }
    for (const texture of root.listTextures()) if (texture.listParents().every((parent) => parent === root)) texture.dispose();
  }
  if (redrawn) notes.push("WebP or AVIF textures were redrawn as PNG or JPEG, the only images VRM apps read.");
  if (dropped) notes.push(`${dropped} GPU-compressed (KTX2) texture${dropped === 1 ? " was" : "s were"} left out: VRM apps cannot read them.`);
  const clips = root.listAnimations().length;
  for (const animation of root.listAnimations()) animation.dispose();
  if (clips) notes.push(`The model's ${clips === 1 ? "animation was" : `${clips} animations were`} left out: VRM apps move the avatar themselves, from your tracking.`);
  for (const node of root.listNodes()) node.setCamera(null);

  unshareMeshes(doc);

  const rig = buildRig(doc);
  const { map, byNames } = mapHumanoid(rig);
  if (options.version === "0") {
    const added: string[] = [];
    const insertPassThrough = (boneKey: "chest" | "neck", nodeName: string, parentKey: string, childKey: string, t: number, carryArms: boolean) => {
      if (map.has(boneKey)) return;
      const pIdx = map.get(parentKey);
      const cIdx = map.get(childKey);
      if (pIdx === undefined || cIdx === undefined) return;
      const pNode = rig.nodes[pIdx];
      const pPos = pos(rig, pIdx);
      const cPos = pos(rig, cIdx);
      const mid: Vec3 = [
        pPos[0] + (cPos[0] - pPos[0]) * t,
        pPos[1] + (cPos[1] - pPos[1]) * t,
        pPos[2] + (cPos[2] - pPos[2]) * t,
      ];
      const inserted = doc.createNode(nodeName);
      pNode.addChild(inserted);
      const newIdx = rig.nodes.length;
      rig.nodes.push(inserted);
      rig.index.set(inserted, newIdx);
      rig.parent.push(pIdx);
      rig.children.push([]);
      rig.children[pIdx].push(newIdx);
      rig.world.push(translation(mid));
      rig.joints.add(newIdx);
      rig.parsed.push(parseName(nodeName));
      map.set(boneKey, newIdx);

      // Re-parent the branch from pIdx to newIdx along the spine->head path (and arms under chest when directly on spine).
      const moveSet = new Set<number>();
      const down = pathDown(rig, pIdx, cIdx);
      if (down.length > 0) moveSet.add(down[0]);
      if (carryArms) {
        for (const armKey of ["leftShoulder", "rightShoulder", "leftUpperArm", "rightUpperArm"]) {
          const aIdx = map.get(armKey);
          if (aIdx === undefined) continue;
          const armPath = pathDown(rig, pIdx, aIdx);
          if (armPath.length > 0 && armPath[0] !== newIdx) moveSet.add(armPath[0]);
        }
      }
      for (const childIdx of moveSet) {
        if (childIdx === newIdx || rig.parent[childIdx] !== pIdx) continue;
        const childNode = rig.nodes[childIdx];
        pNode.removeChild(childNode);
        inserted.addChild(childNode);
        rig.children[pIdx] = rig.children[pIdx].filter((i) => i !== childIdx);
        rig.children[newIdx].push(childIdx);
        rig.parent[childIdx] = newIdx;
      }
      added.push(boneKey);
    };
    insertPassThrough("chest", "Chest", "spine", map.has("neck") ? "neck" : "head", 0.55, true);
    insertPassThrough("neck", "Neck", map.has("upperChest") ? "upperChest" : "chest", "head", 0.78, false);
    if (added.length) {
      notes.push(`Added a pass-through ${added.join(" and ")} bone between spine and head so VRM 0.x apps accept this skeleton.`);
    }
    const missing = REQUIRED_0.filter((b) => !map.has(b));
    if (missing.length) {
      throw new VrmWriteError(`VRM 0.x needs ${missing.map((b) => (b === "chest" ? "a chest bone (a second spine bone)" : "a neck bone")).join(" and ")}, which this skeleton does not have. Choose VRM 1.0, which does not.`);
    }
  }
  if (!byNames) notes.push("Its bone names say nothing about the body, so the bones were matched by the skeleton's shape: check the arms and legs move the right way in your VRM app.");

  const { feetY } = placeHumanoid(rig, map, notes);
  const at = (bone: string) => pos(rig, map.get(bone)!);

  // Bake every mesh into the normalized skeleton.
  const prims: Primitive[] = [];
  let triangles = 0;
  const meshNodes: Array<{ node: Node; mesh: Mesh }> = [];
  for (const [i, node] of rig.nodes.entries()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    meshNodes.push({ node, mesh });
    const skin = node.getSkin();
    for (const prim of mesh.listPrimitives()) {
      const indices = prim.getIndices();
      const vertices = prim.getAttribute("POSITION")?.getCount() ?? 0;
      if (prim.getMode() === 4) triangles += Math.floor((indices ? indices.getCount() : vertices) / 3);
      prims.push(prim);
      if (skin) {
        const ibm = skin.getInverseBindMatrices();
        const matrices = skin.listJoints().map((joint, k) => {
          const world = rig.world[rig.index.get(joint)!];
          const inverse = ibm ? fromArray(ibm.getElement(k, [])) : identity();
          return multiply(world, inverse);
        });
        bakeSkinned(doc, prim, matrices);
      } else {
        const p = position(rig.world[i]);
        bakeRigid(doc, prim, multiply(translation([-p[0], -p[1], -p[2]]), rig.world[i]));
      }
    }
  }

  // Feet on the floor, hips over the origin; VRM 0.x faces -Z.
  let minY = Infinity;
  for (const node of meshNodes) {
    const skinned = Boolean(node.node.getSkin());
    const offset = skinned ? [0, 0, 0] : position(rig.world[rig.index.get(node.node)!]);
    for (const prim of node.mesh.listPrimitives()) {
      const array = prim.getAttribute("POSITION")?.getArray();
      if (!array) continue;
      for (let d = 1; d < array.length; d += 3) minY = Math.min(minY, array[d] + offset[1]);
    }
  }
  if (!Number.isFinite(minY)) minY = feetY;
  const hips = at("hips");
  const settle = translation([-hips[0], -minY, -hips[2]]);
  const final = options.version === "0" ? multiply(rotationAxis("Y", 180), settle) : settle;
  for (let i = 0; i < rig.world.length; i++) rig.world[i] = multiply(final, rig.world[i]);
  // Skinned vertices were baked in world space: move them with the skeleton. Rigid ones are relative to their
  // node, so only their direction turns.
  const skinnedPrims = meshNodes.filter((m) => m.node.getSkin()).flatMap((m) => m.mesh.listPrimitives());
  const rigidPrims = meshNodes.filter((m) => !m.node.getSkin()).flatMap((m) => m.mesh.listPrimitives());
  transformAll(skinnedPrims, final);
  const turnOnly = options.version === "0" ? rotationAxis("Y", 180) : identity();
  if (options.version === "0") transformAll(rigidPrims, turnOnly);

  // Normalize: every node keeps its world position and loses its rotation and scale.
  const positions = rig.world.map(position);
  rig.nodes.forEach((node, i) => {
    const p = positions[i];
    const parent = rig.parent[i];
    const local = parent === null ? p : sub(p, positions[parent]);
    node.setTranslation(local).setRotation([0, 0, 0, 1]).setScale([1, 1, 1]);
  });
  // What sways, and what it is kept out of (sway-write.ts), in the same normalized bones and in metres.
  let swaying = false;
  const measured = (i: number) => Math.cbrt(Math.abs(dot(cross([rig.world[i][0], rig.world[i][1], rig.world[i][2]], [rig.world[i][4], rig.world[i][5], rig.world[i][6]]), [rig.world[i][8], rig.world[i][9], rig.world[i][10]]))) || 1;
  rig.nodes.forEach((node, i) => {
    const extras = node.getExtras() as Json, sway = swayOf(extras), bodies = swayBodiesOf(extras);
    if (!sway && !bodies.length) return;
    const size = measured(i), local = (p: Vec3) => sub(transformPoint(rig.world[i], p[0], p[1], p[2]), positions[i]);
    node.setExtras({
      ...extras,
      ...(sway ? { sway: { ...(extras.sway as Json), radius: sway.radius * size } } : {}),
      ...(bodies.length ? { swayBodies: bodies.map((b) => ({ at: local(b.at), ...(b.to ? { to: local(b.to) } : {}), radius: b.radius * size, groups: b.groups })) } : {}),
    });
    if (!sway) return;
    swaying = true;
    // VRM 1.0 moves every joint of a line but its last: a bone that ends one and still moves the mesh gets an end of its own.
    if (options.version !== "1" || !rig.weighted.has(i) || node.listChildren().some((c) => swayOf(c.getExtras() as Json))) return;
    const from = rig.parent[i] === null ? null : sub(positions[i], positions[rig.parent[i]!]), along = from && len(from) > 1e-4 ? norm(from) : ([0, -1, 0] as Vec3);
    node.addChild(doc.createNode(`${node.getName()}_end`).setTranslation([along[0] * 0.07, along[1] * 0.07, along[2] * 0.07]).setExtras({ sway: { ...(extras.sway as Json), radius: 0 } }));
  });
  // Skinned meshes hang at the scene's root with no transform: their vertices already stand where they render.
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  for (const { node } of meshNodes) {
    if (!node.getSkin() || node.listChildren().length) continue;
    const parent = node.getParentNode();
    if (parent) {
      parent.removeChild(node);
      scene?.addChild(node);
    }
    node.setTranslation([0, 0, 0]);
  }
  for (const skin of root.listSkins()) {
    const data = new Float32Array(skin.listJoints().length * 16);
    skin.listJoints().forEach((joint, k) => {
      const p = positions[rig.index.get(joint)!];
      data.set(translation([-p[0], -p[1], -p[2]]), k * 16);
    });
    const old = skin.getInverseBindMatrices();
    skin.setInverseBindMatrices(doc.createAccessor("inverseBindMatrices").setType("MAT4").setArray(data).setBuffer(old?.getBuffer() ?? root.listBuffers()[0]));
  }

  // Blend shape names on each primitive too, where UniVRM 0.x reads them.
  for (const { mesh } of meshNodes) {
    const names = (mesh.getExtras() as Json | null)?.targetNames;
    if (Array.isArray(names)) for (const prim of mesh.listPrimitives()) prim.setExtras({ ...(prim.getExtras() as Json), targetNames: names });
  }

  const expressions = findExpressions(meshNodes);

  // Tag what the VRM data points at, write the glTF, then find the tags' indices in its JSON.
  for (const [bone, i] of map) rig.nodes[i].setExtras({ ...(rig.nodes[i].getExtras() as Json), [TAG]: bone });
  meshNodes.forEach(({ node, mesh }, k) => {
    node.setExtras({ ...(node.getExtras() as Json), [MESH_TAG]: `meshnode:${k}` });
    mesh.setExtras({ ...(mesh.getExtras() as Json), [MESH_TAG]: `mesh:${k}` });
  });
  await doc.transform(prune({ propertyTypes: ["Accessor"], keepLeaves: true, keepAttributes: true }));
  root.getAsset().generator = "Almighty VRM writer (almighty.you)";
  // Each kind of vertex data in a stretch of its own. Mixed, as the library writes by default, an avatar turns into a burst of spikes
  // in apps with a UniVRM before 0.108.0 (it read past byteStride), and does not open in programs with an older three-vrm.
  const glb = await new WebIO().registerExtensions(ALL_EXTENSIONS).setVertexLayout(VertexLayout.SEPARATE).writeBinary(doc);
  const { json, bin } = readGlbChunks(glb);

  const nodeOf = new Map<string, number>();
  const meshOf = new Map<string, number>();
  const jsonNodes = (json.nodes as Json[] | undefined) ?? [];
  jsonNodes.forEach((n, i) => {
    const extras = n.extras as Json | undefined;
    for (const key of [TAG, MESH_TAG]) {
      const tag = extras?.[key];
      if (typeof tag === "string") nodeOf.set(tag, i);
    }
    if (extras) {
      delete extras[TAG];
      delete extras[MESH_TAG];
      delete extras.humanBone;
      if (!Object.keys(extras).length) delete n.extras;
    }
  });
  ((json.meshes as Json[] | undefined) ?? []).forEach((m, i) => {
    const extras = m.extras as Json | undefined;
    const tag = extras?.[MESH_TAG];
    if (typeof tag === "string") meshOf.set(tag, i);
    if (extras) {
      delete extras[MESH_TAG];
      delete extras.vrmExpressions;
      if (!Object.keys(extras).length) delete m.extras;
    }
  });
  const meshNodeIndex = (k: number) => nodeOf.get(`meshnode:${k}`);
  const meshIndex = (k: number) => meshOf.get(`mesh:${k}`);
  const meshKey = new Map(meshNodes.map(({ mesh }, k) => [mesh, k] as const));

  // Thumbnail: an image (VRM 1.0) and a texture pointing at it (VRM 0.x).
  let thumbnailImage: number | null = null, thumbnailTexture: number | null = null;
  let binOut = bin ?? new Uint8Array(0);
  if (options.thumbnail && options.thumbnail.byteLength) {
    const pad = (n: number) => (n + 3) & ~3;
    const offset = pad(binOut.byteLength);
    const merged = new Uint8Array(pad(offset + options.thumbnail.byteLength));
    merged.set(binOut, 0);
    merged.set(options.thumbnail, offset);
    binOut = merged;
    const views = ((json.bufferViews as Json[] | undefined) ?? (json.bufferViews = [])) as Json[];
    views.push({ buffer: 0, byteOffset: offset, byteLength: options.thumbnail.byteLength });
    const images = ((json.images as Json[] | undefined) ?? (json.images = [])) as Json[];
    images.push({ name: "thumbnail", bufferView: views.length - 1, mimeType: "image/png" });
    thumbnailImage = images.length - 1;
    const textures = ((json.textures as Json[] | undefined) ?? (json.textures = [])) as Json[];
    textures.push({ source: thumbnailImage });
    thumbnailTexture = textures.length - 1;
    const buffers = (json.buffers as Json[] | undefined) ?? [];
    if (buffers[0]) buffers[0].byteLength = binOut.byteLength;
    else json.buffers = [{ byteLength: binOut.byteLength }];
  }

  if (options.toon) writeToon1(json, options.version);
  const name = options.name.trim() || "Avatar";
  const author = options.author.trim() || "Unknown";
  const headNode = nodeOf.get("head")!;
  const eyes = ["leftEye", "rightEye"].filter((b) => map.has(b));
  const eyeOffset: Vec3 = eyes.length
    ? (() => {
        const head = positions[map.get("head")!];
        const mid = eyes.map((b) => positions[map.get(b)!]).reduce((a, b) => [a[0] + b[0] / eyes.length, a[1] + b[1] / eyes.length, a[2] + b[2] / eyes.length], [0, 0, 0] as Vec3);
        return sub(mid, head);
      })()
    : [0, 0.06, 0];
  const usedBones = HUMAN_BONES.filter((b) => nodeOf.has(b));

  let vrm: Json;
  let extensionName: string;
  if (options.version === "1") {
    extensionName = "VRMC_vrm";
    const preset: Json = {};
    for (const [key, binds] of expressions) {
      preset[key] = {
        morphTargetBinds: binds.map((b) => ({ node: meshNodeIndex(meshKey.get(b.mesh)!), index: b.index, weight: 1 })),
        isBinary: false,
        overrideBlink: "none",
        overrideLookAt: "none",
        overrideMouth: "none",
      };
    }
    vrm = {
      specVersion: "1.0",
      meta: {
        name,
        version: "1.0",
        authors: options.authors?.length ? options.authors : [author],
        ...(thumbnailImage !== null ? { thumbnailImage } : {}),
        licenseUrl: "https://vrm.dev/licenses/1.0/",
        avatarPermission: "onlyAuthor",
        allowExcessivelyViolentUsage: false,
        allowExcessivelySexualUsage: false,
        commercialUsage: "personalNonProfit",
        allowPoliticalOrReligiousUsage: false,
        allowAntisocialOrHateUsage: false,
        creditNotation: "required",
        allowRedistribution: false,
        modification: "prohibited",
      },
      humanoid: { humanBones: Object.fromEntries(usedBones.map((b) => [b, { node: nodeOf.get(b)! }])) },
      firstPerson: { meshAnnotations: meshNodes.map((_, k) => ({ node: meshNodeIndex(k)!, type: "auto" })) },
      lookAt: {
        offsetFromHeadBone: eyeOffset,
        type: eyes.length === 2 ? "bone" : "expression",
        rangeMapHorizontalInner: { inputMaxValue: 90, outputScale: eyes.length === 2 ? 10 : 1 },
        rangeMapHorizontalOuter: { inputMaxValue: 90, outputScale: eyes.length === 2 ? 10 : 1 },
        rangeMapVerticalDown: { inputMaxValue: 90, outputScale: eyes.length === 2 ? 10 : 1 },
        rangeMapVerticalUp: { inputMaxValue: 90, outputScale: eyes.length === 2 ? 10 : 1 },
      },
      expressions: { preset },
    };
  } else {
    extensionName = "VRM";
    const curve = [0, 0, 0, 1, 1, 1, 1, 0];
    const groups: Json[] = [];
    const presets0 = ["neutral", "a", "i", "u", "e", "o", "blink", "joy", "angry", "sorrow", "fun", "lookup", "lookdown", "lookleft", "lookright", "blink_l", "blink_r"];
    const byPreset0 = new Map<string, Bind[]>();
    for (const [key, binds] of expressions) if (PRESET_0X[key]) byPreset0.set(PRESET_0X[key], binds);
    const label = (p: string) => (p.length <= 1 ? p.toUpperCase() : p.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join("_"));
    for (const p of presets0) {
      const binds = byPreset0.get(p) ?? [];
      groups.push({ name: label(p), presetName: p, binds: binds.map((b) => ({ mesh: meshIndex(meshKey.get(b.mesh)!), index: b.index, weight: 100 })), materialValues: [], isBinary: false });
    }
    const surprised = expressions.get("surprised");
    if (surprised) groups.push({ name: "Surprised", presetName: "unknown", binds: surprised.map((b) => ({ mesh: meshIndex(meshKey.get(b.mesh)!), index: b.index, weight: 100 })), materialValues: [], isBinary: false });
    const range = { curve, xRange: 90, yRange: 10 };
    vrm = {
      exporterVersion: "Almighty-VRM-1.0",
      specVersion: "0.0",
      meta: {
        title: name,
        version: "1.0",
        author,
        contactInformation: "",
        reference: "",
        ...(thumbnailTexture !== null ? { texture: thumbnailTexture } : {}),
        allowedUserName: "OnlyAuthor",
        violentUssageName: "Disallow",
        sexualUssageName: "Disallow",
        commercialUssageName: "Disallow",
        otherPermissionUrl: "",
        licenseName: "Redistribution_Prohibited",
        otherLicenseUrl: "",
      },
      humanoid: {
        humanBones: usedBones.map((b) => ({ bone: boneName0(b), node: nodeOf.get(b)!, useDefaultValues: true })),
        armStretch: 0.05,
        legStretch: 0.05,
        upperArmTwist: 0.5,
        lowerArmTwist: 0.5,
        upperLegTwist: 0.5,
        lowerLegTwist: 0.5,
        feetSpacing: 0,
        hasTranslationDoF: false,
      },
      firstPerson: {
        firstPersonBone: headNode,
        // VRM 0.x states the offset in Unity's axes (z mirrored from glTF's).
        firstPersonBoneOffset: { x: eyeOffset[0], y: eyeOffset[1], z: -eyeOffset[2] },
        meshAnnotations: meshNodes.map((_, k) => ({ mesh: meshIndex(k)!, firstPersonFlag: "Auto" })),
        lookAtTypeName: eyes.length === 2 ? "Bone" : "BlendShape",
        lookAtHorizontalInner: eyes.length === 2 ? range : { curve, xRange: 90, yRange: 1 },
        lookAtHorizontalOuter: eyes.length === 2 ? range : { curve, xRange: 90, yRange: 1 },
        lookAtVerticalDown: eyes.length === 2 ? range : { curve, xRange: 90, yRange: 1 },
        lookAtVerticalUp: eyes.length === 2 ? range : { curve, xRange: 90, yRange: 1 },
      },
      blendShapeMaster: { blendShapeGroups: groups },
      secondaryAnimation: { boneGroups: [], colliderGroups: [] },
      materialProperties: ((json.materials as Json[] | undefined) ?? []).map((m) => options.toon ? toon0(m) : ({
        name: typeof m.name === "string" ? m.name : "material",
        shader: "VRM_USE_GLTFSHADER",
        renderQueue: -1,
        floatProperties: {},
        vectorProperties: {},
        textureProperties: {},
        keywordMap: {},
        tagMap: {},
      })),
    };
  }
  json.extensions = { ...((json.extensions as Json | undefined) ?? {}), [extensionName]: vrm };
  json.extensionsUsed = [...new Set([...(((json.extensionsUsed as string[] | undefined) ?? [])), extensionName])];
  const springs = swaying ? writeSprings(json, options.version, new Set(usedBones.map((b) => nodeOf.get(b)!))) : 0;
  const bytes = writeGlb(json, binOut);

  // Height, feet to the top of the head: the highest skinned vertex.
  let top = 0;
  for (const prim of skinnedPrims) {
    const array = prim.getAttribute("POSITION")?.getArray();
    if (array) for (let d = 1; d < array.length; d += 3) top = Math.max(top, array[d]);
  }
  const fingers = SIDES.some((s) => FINGERS.some((f) => map.has(`${s}${f}${FINGER_PARTS[f][0]}`)));
  if (!expressions.has("blink") && !expressions.has("aa")) notes.push("It has no blend shapes for blinking or mouth shapes, so the face will not move in VRM apps: the head, body, arms and hands will.");
  if (!fingers) notes.push("No finger bones were found: the hands stay open in VRM apps.");
  return { bytes, bones: usedBones.length, fingers, expressions: [...expressions.keys()], triangles, heightM: top, springs, notes };
}
