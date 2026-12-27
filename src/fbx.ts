/**
 * An FBX file as a glTF document: its skeleton, skinned meshes, blend shapes, materials and embedded pictures.
 *
 * three.js's FBXLoader reads the file. In a web page it hands pictures to an <img>; here a small stand-in for that
 * element keeps their bytes, so they reach the avatar unchanged. Animations are not read: a VRM avatar carries none.
 */
import { resolveObjectURL } from "node:buffer";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Document, type Material, type Node, type Texture } from "@gltf-transform/core";
import { weld } from "@gltf-transform/functions";
import * as THREE from "three";
import { FBXLoader } from "three/addons/loaders/FBXLoader.js";

class Picture {
  private loaded: ((event: unknown) => void)[] = [];
  private at = "";
  get src() { return this.at; }
  set src(at: string) { this.at = at; for (const tell of [...this.loaded]) tell.call(this, { type: "load" }); }
  addEventListener(type: string, tell: (event: unknown) => void) { if (type === "load") this.loaded.push(tell); }
  removeEventListener(type: string, tell: (event: unknown) => void) { this.loaded = this.loaded.filter((known) => known !== tell); }
}

const SAME = new THREE.Matrix4();
type Look = THREE.Material & { color?: THREE.Color; map?: THREE.Texture | null; normalMap?: THREE.Texture | null };
const kindOf = (b: Uint8Array) => (b[0] === 0x89 ? "image/png" : b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg" : b[8] === 0x57 && b[9] === 0x45 ? "image/webp" : null);

export async function readFbx(bytes: Uint8Array, file = "model.fbx"): Promise<Document> {
  const page = globalThis as { document?: unknown }, before = page.document;
  page.document = { createElementNS: () => new Picture() };
  let model: THREE.Group;
  const said = console.warn;
  console.warn = () => {};
  try {
    model = new FBXLoader().parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, "");
  } finally {
    console.warn = said;
    page.document = before;
  }
  model.updateMatrixWorld(true);

  const doc = new Document(), scene = doc.createScene(), buffer = doc.createBuffer(), nodes = new Map<THREE.Object3D, Node>();
  const place = (object: THREE.Object3D): Node => {
    const node = doc.createNode((object.userData.originalName as string | undefined) ?? object.name).setTranslation(object.position.toArray()).setRotation(object.quaternion.toArray() as [number, number, number, number]).setScale(object.scale.toArray());
    nodes.set(object, node);
    fill(object, node);
    return node;
  };
  // A bone that moves two meshes is read as two bones, one inside the other and both in the same place: they are one here.
  const fill = (object: THREE.Object3D, node: Node) => {
    for (const child of object.children) {
      if ((child as THREE.Bone).isBone && (object as THREE.Bone).isBone && (child.userData.originalName ?? child.name) === (object.userData.originalName ?? object.name) && child.matrix.equals(SAME)) { nodes.set(child, node); fill(child, node); }
      else node.addChild(place(child));
    }
  };
  scene.addChild(place(model));

  const pictures = new Map<string, Promise<Texture | null>>(), missing = new Set<string>();
  const picture = (map: THREE.Texture | null | undefined) => {
    const src = (map?.image as Picture | undefined)?.src;
    if (!src) return Promise.resolve(null);
    if (!pictures.has(src)) pictures.set(src, (async () => {
      let found: Uint8Array | null = null;
      if (src.startsWith("blob:")) { const blob = resolveObjectURL(src); if (blob) found = new Uint8Array(await blob.arrayBuffer()); }
      // A picture the FBX only names is looked for beside it, and in a "textures" folder beside it.
      else for (const at of [src, basename(src.replaceAll("\\", "/")), join("textures", basename(src.replaceAll("\\", "/")))]) { found ??= await readFile(join(dirname(file), at)).then((b) => new Uint8Array(b), () => null); }
      const kind = found && kindOf(found);
      if (!found || !kind) { missing.add(basename(src.replaceAll("\\", "/"))); return null; }
      return doc.createTexture(map!.name).setImage(found).setMimeType(kind);
    })());
    return pictures.get(src)!;
  };
  const materials = new Map<THREE.Material, Material>();
  const material = async (from: Look): Promise<Material> => {
    const known = materials.get(from);
    if (known) return known;
    const c = from.color ?? new THREE.Color(1, 1, 1), made = doc.createMaterial(from.name).setMetallicFactor(0).setRoughnessFactor(0.9).setDoubleSided(from.side === THREE.DoubleSide);
    materials.set(from, made);
    const map = await picture(from.map), normal = await picture(from.normalMap);
    made.setBaseColorFactor([c.r, c.g, c.b, from.opacity]).setBaseColorTexture(map).setNormalTexture(normal);
    if (from.opacity < 1) made.setAlphaMode("BLEND");
    return made;
  };

  const meshes: THREE.Mesh[] = [];
  model.traverse((object) => { if ((object as THREE.Mesh).isMesh) meshes.push(object as THREE.Mesh); });
  if (!meshes.length) throw new Error("This FBX holds no mesh, only a skeleton or an animation. Use the file with the character in it (Mixamo: \"With Skin\").");
  for (const from of meshes) {
    const { geometry } = from, looks = [from.material].flat() as Look[], mesh = doc.createMesh(from.name), node = nodes.get(from)!, count = geometry.attributes.position.count;
    const names = Object.entries(from.morphTargetDictionary ?? {}).sort((a, b) => a[1] - b[1]).map(([name]) => name);
    if (names.length) mesh.setExtras({ targetNames: names }).setWeights(names.map(() => 0));
    const groups = geometry.groups.length ? geometry.groups : [{ start: 0, count, materialIndex: 0 }];
    for (const which of new Set(groups.map((g) => g.materialIndex ?? 0))) {
      const parts = groups.filter((g) => (g.materialIndex ?? 0) === which), total = parts.reduce((n, g) => n + Math.min(g.count, count - g.start), 0);
      const cut = <T extends Float32Array | Uint16Array>(source: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, out: T, flip = false): T => {
        let at = 0;
        for (const g of parts) for (let i = g.start; i < g.start + Math.min(g.count, count - g.start); i++) for (let k = 0; k < source.itemSize; k++) out[at++] = flip && k === 1 ? 1 - source.getComponent(i, k) : source.getComponent(i, k);
        return out;
      };
      const accessor = (type: "VEC2" | "VEC3" | "VEC4", array: Float32Array | Uint16Array) => doc.createAccessor().setType(type).setArray(array as Float32Array<ArrayBuffer>).setBuffer(buffer);
      const a = geometry.attributes, prim = doc.createPrimitive().setMaterial(await material(looks[which] ?? looks[0])).setAttribute("POSITION", accessor("VEC3", cut(a.position, new Float32Array(total * 3))));
      if (a.normal) prim.setAttribute("NORMAL", accessor("VEC3", cut(a.normal, new Float32Array(total * 3))));
      // An FBX counts a texture's height from the bottom, glTF from the top.
      if (a.uv) prim.setAttribute("TEXCOORD_0", accessor("VEC2", cut(a.uv, new Float32Array(total * 2), true)));
      if (a.skinIndex && a.skinWeight) prim.setAttribute("JOINTS_0", accessor("VEC4", cut(a.skinIndex, new Uint16Array(total * 4)))).setAttribute("WEIGHTS_0", accessor("VEC4", cut(a.skinWeight, new Float32Array(total * 4))));
      for (const target of names.length ? (geometry.morphAttributes.position ?? []) : []) {
        const moved = cut(target, new Float32Array(total * 3));
        if (!geometry.morphTargetsRelative) { const rest = prim.getAttribute("POSITION")!.getArray()!; for (let i = 0; i < moved.length; i++) moved[i] -= rest[i]; }
        prim.addTarget(doc.createPrimitiveTarget().setAttribute("POSITION", accessor("VEC3", moved)));
      }
      mesh.addPrimitive(prim);
    }
    node.setMesh(mesh);
    if ((from as THREE.SkinnedMesh).isSkinnedMesh) {
      const { skeleton, bindMatrix } = from as THREE.SkinnedMesh, inverse = new Float32Array(skeleton.bones.length * 16), skin = doc.createSkin(from.name);
      skeleton.bones.forEach((bone, i) => { skin.addJoint(nodes.get(bone)!); inverse.set(skeleton.boneInverses[i].clone().multiply(bindMatrix).toArray(), i * 16); });
      node.setSkin(skin.setInverseBindMatrices(doc.createAccessor().setType("MAT4").setArray(inverse).setBuffer(buffer)));
    }
  }
  await doc.transform(weld());
  if (missing.size) doc.getRoot().setExtras({ missingPictures: [...missing] });
  return doc;
}
