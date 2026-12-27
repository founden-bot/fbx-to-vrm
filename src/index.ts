import { basename, extname } from "node:path";
import sharp from "sharp";
import { openModel } from "./open.ts";
import { writeVrm, type VrmImageOp, type VrmWriteResult } from "./vrm-write.ts";

export { openModel } from "./open.ts";
export { VrmWriteError, writeVrm, type VrmImageOp, type VrmVersion, type VrmWriteOptions, type VrmWriteResult } from "./vrm-write.ts";

/** VRM apps read PNG and JPEG only, so a WebP or AVIF texture is redrawn: PNG where it has see-through parts, JPEG otherwise. */
export const redraw: VrmImageOp = async (texture) => {
  const bytes = texture.getImage();
  if (!bytes) return null;
  try {
    const image = sharp(bytes), clear = !(await image.stats()).isOpaque;
    return clear ? { bytes: new Uint8Array(await image.png().toBuffer()), mimeType: "image/png" } : { bytes: new Uint8Array(await image.jpeg({ quality: 92 }).toBuffer()), mimeType: "image/jpeg" };
  } catch {
    return null;
  }
};

export interface ConvertOptions { version?: "0" | "1"; name?: string; author?: string; toon?: boolean }

/** Turns a rigged FBX, GLB or glTF file into the bytes of a .vrm avatar. */
export async function toVrm(file: string, options: ConvertOptions = {}): Promise<VrmWriteResult> {
  return writeVrm(await openModel(file), { version: options.version ?? "0", name: options.name ?? basename(file, extname(file)), author: options.author ?? "Unknown", toon: options.toon }, redraw);
}
