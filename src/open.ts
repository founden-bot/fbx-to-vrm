/** Opens a rigged character as a glTF document: GLB and glTF directly (Draco and meshopt compression included), FBX through fbx.ts. */
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { NodeIO, type Document } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import draco from "draco3dgltf";
import { MeshoptDecoder } from "meshoptimizer";
import { readFbx } from "./fbx.ts";

export async function openModel(file: string): Promise<Document> {
  const kind = extname(file).toLowerCase();
  if (![".fbx", ".glb", ".gltf", ".vrm"].includes(kind)) throw new Error(`A ${kind || "nameless"} file cannot be opened here. Use an FBX, GLB or glTF file.`);
  if (kind === ".fbx") return readFbx(new Uint8Array(await readFile(file)), file);
  await MeshoptDecoder.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "draco3d.decoder": await draco.createDecoderModule(), "meshopt.decoder": MeshoptDecoder });
  return kind === ".gltf" ? io.read(file) : io.readBinary(new Uint8Array(await readFile(file)));
}
