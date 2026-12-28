import assert from "node:assert/strict";
import { test } from "node:test";
import { Document, NodeIO, type Node } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { openModel, redraw, toVrm, writeVrm } from "../src/index.ts";
import { readGlbChunks } from "../src/gltf-container.ts";

const FBX = "examples/fox.fbx", GLB = "examples/fox.glb";
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
type Json = Record<string, any>;

async function places(bytes: Uint8Array) {
  const doc = await io.readBinary(bytes), at = new Map<string, number[]>();
  const walk = (node: Node, from: number[]) => {
    const here = node.getTranslation().map((v, i) => v + from[i]);
    assert.deepEqual(node.getRotation().map((v) => Math.abs(Math.round(v * 1e5) / 1e5)), [0, 0, 0, 1], `${node.getName()} is turned`);
    at.set(node.getName(), here);
    node.listChildren().forEach((child) => walk(child, here));
  };
  doc.getRoot().listScenes()[0].listChildren().forEach((node) => walk(node, [0, 0, 0]));
  return { doc, at };
}

test("an FBX becomes a VRM 0.x avatar with fingers, a face and its pictures", async () => {
  const made = await toVrm(FBX, { name: "Fox", author: "Almighty" }), json = readGlbChunks(made.bytes).json as Json;
  assert.equal(made.bones, 52);
  assert.ok(made.fingers);
  assert.ok(Math.abs(made.heightM - 1.6) < 0.02);
  for (const face of ["blink", "aa", "ih", "ou", "ee", "oh", "happy"]) assert.ok(made.expressions.includes(face), face);
  assert.equal(json.extensions.VRM.meta.title, "Fox");
  assert.equal(new Set(json.extensions.VRM.humanoid.humanBones.map((b: Json) => b.bone)).size, 52);
  assert.ok(json.images.length >= 1);
  for (const image of json.images) assert.match(image.mimeType, /^image\/(png|jpeg)$/);
});

test("the same FBX as VRM 1.0", async () => {
  const made = await toVrm(FBX, { version: "1" }), vrm = (readGlbChunks(made.bytes).json as Json).extensions.VRMC_vrm;
  assert.equal(vrm.specVersion, "1.0");
  assert.equal(Object.keys(vrm.humanoid.humanBones).length, 52);
  assert.ok(vrm.expressions.preset.blink);
});

test("an FBX and a GLB of one character make the same avatar, standing in a T-pose on the floor", async () => {
  const [a, b] = await Promise.all([toVrm(FBX, { version: "1" }).then((m) => places(m.bytes)), toVrm(GLB, { version: "1" }).then((m) => places(m.bytes))]);
  let same = 0;
  for (const [name, p] of a.at) {
    const q = name.startsWith("mixamorig:") ? b.at.get(name) : undefined;
    if (!q) continue;
    same++;
    assert.ok(Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < 0.001, name);
  }
  assert.ok(same > 60);
  for (const side of ["Left", "Right"]) {
    const arm = a.at.get(`mixamorig:${side}Arm`)!, hand = a.at.get(`mixamorig:${side}Hand`)!;
    assert.ok(Math.abs(arm[1] - hand[1]) < 0.02, `${side} arm is level`);
  }
  let low = Infinity;
  for (const mesh of a.doc.getRoot().listMeshes()) for (const prim of mesh.listPrimitives()) low = Math.min(low, prim.getAttribute("POSITION")!.getMinNormalized([])[1]);
  assert.ok(Math.abs(low) < 0.005);
});

test("a character in centimetres is brought to metres", async () => {
  const doc = await openModel(GLB), scene = doc.getRoot().listScenes()[0], big = doc.createNode("cm").setScale([100, 100, 100]);
  for (const child of scene.listChildren()) { scene.removeChild(child); big.addChild(child); }
  scene.addChild(big);
  const made = await writeVrm(doc, { version: "0", name: "Fox", author: "Almighty" }, redraw);
  assert.ok(Math.abs(made.heightM - 1.6) < 0.02);
});

test("each kind of vertex data has a stretch of its own, as apps with a UniVRM before 0.108 need", async () => {
  for (const version of ["0", "1"] as const) {
    const { json } = readGlbChunks((await toVrm(GLB, { version })).bytes) as { json: Json };
    const size = (a: Json) => ({ 5121: 1, 5123: 2, 5125: 4, 5126: 4 } as Json)[a.componentType] * ({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 } as Json)[a.type];
    for (const a of json.accessors) if (a.bufferView !== undefined) assert.ok([undefined, 0, size(a)].includes(json.bufferViews[a.bufferView].byteStride), `${a.name || a.type} is mixed with others`);
  }
});

test("a model without a skeleton is refused with what to do", async () => {
  await assert.rejects(writeVrm(new Document(), { version: "0", name: "Box", author: "Almighty" }, redraw), /no skeleton/);
});
