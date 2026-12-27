/**
 * glTF <-> GLB, LOSSLESS: container rewriting. Neither direction decodes
 * anything: buffer ranges and image bytes are moved, never re-encoded, so a Draco, meshopt, quantized or
 * KTX2 model comes out exactly as compressed as it went in, in milliseconds, with no decoder to load.
 *
 *   packGltf    a .gltf (JSON) plus the files it points to (.bin buffers, images, or data: URIs inside it)
 *               -> one .glb: every buffer range and image goes into a single BIN chunk.
 *   unpackGlb   a .glb -> a .gltf, its .bin, and each embedded image as its own file.
 *
 * Index remapping is generic: in glTF every "bufferView" key holds a bufferView index and every "buffer"
 * key a buffer index (core and extensions alike, e.g. KHR_draco_mesh_compression.bufferView,
 * EXT_meshopt_compression.buffer), so a walk over the whole JSON remaps extensions this file has never
 * heard of. EXT_meshopt_compression fallback buffers (buffers with no data by design) are kept as they are.
 */

type Json = Record<string, unknown>;

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

export class GltfContainerError extends Error {}

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", avif: "image/avif", ktx2: "image/ktx2",
};
const EXTENSION_BY_MIME: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/avif": "avif", "image/ktx2": "ktx2",
};

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function list(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}
const pad4 = (n: number) => (n + 3) & ~3;

/** The image format from its first bytes (an image's own header is the truth; names and URIs can lie). */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70 && bytes[8] === 0x61 && bytes[9] === 0x76 && bytes[10] === 0x69 && bytes[11] === 0x66) return "image/avif";
  if (bytes.length >= 12 && bytes[0] === 0xab && bytes[1] === 0x4b && bytes[2] === 0x54 && bytes[3] === 0x58 && bytes[4] === 0x20 && bytes[5] === 0x32 && bytes[6] === 0x30) return "image/ktx2";
  return null;
}

function decodeDataUri(uri: string): Uint8Array | null {
  const match = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(uri);
  if (!match) return null;
  if (match[2]) {
    const binary = atob(match[3]);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }
  return new TextEncoder().encode(decodeURIComponent(match[3]));
}

/** Walk the whole document and rewrite every integer under `key` (skipping the array that defines them). */
function remapIndices(node: unknown, key: "bufferView" | "buffer", map: (index: number) => number, skip: unknown): void {
  if (node === skip) return;
  if (Array.isArray(node)) {
    for (const item of node) remapIndices(item, key, map, skip);
    return;
  }
  if (!isObject(node)) return;
  for (const [k, v] of Object.entries(node)) {
    if (k === key && typeof v === "number" && Number.isInteger(v)) node[k] = map(v);
    else if (typeof v === "object" && v !== null) remapIndices(v, key, map, skip);
  }
}

/** Is this buffer an EXT_meshopt_compression fallback (no data by design)? */
function isMeshoptFallback(buffer: Json): boolean {
  const ext = isObject(buffer.extensions) ? buffer.extensions.EXT_meshopt_compression : undefined;
  return isObject(ext) && ext.fallback === true && typeof buffer.uri !== "string";
}

/** A .glb from its JSON and BIN chunk (each padded as the spec asks). */
export function writeGlb(json: Json, bin: Uint8Array): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = pad4(jsonBytes.byteLength);
  const binLength = pad4(bin.byteLength);
  const total = 12 + 8 + jsonLength + (binLength > 0 ? 8 + binLength : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, CHUNK_JSON, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.byteLength, 20 + jsonLength); // JSON chunk pads with spaces
  if (binLength > 0) {
    const o = 20 + jsonLength;
    view.setUint32(o, binLength, true);
    view.setUint32(o + 4, CHUNK_BIN, true);
    out.set(bin, o + 8); // BIN pads with zeros (already zero)
  }
  return out;
}

/**
 * Pack a .gltf and its files into one .glb. `resolve` returns the bytes of a relative URI (already
 * URL-decoded by the caller's matching), or null when that file was not provided; every missing file is
 * reported at once so they can all be added.
 */
export function packGltf(gltfText: string, resolve: (uri: string) => Uint8Array | null): { glb: Uint8Array; images: number } {
  let json: Json;
  try {
    json = JSON.parse(gltfText) as Json;
  } catch {
    throw new GltfContainerError("This .gltf file is not valid JSON. Try exporting it again.");
  }
  const asset = isObject(json.asset) ? json.asset : null;
  if (!asset || String(asset.version ?? "").split(".")[0] !== "2") throw new GltfContainerError("This is not a glTF 2.0 file. Export it again as glTF 2.0.");

  const buffers = list(json.buffers);
  const bufferViews = list(json.bufferViews);
  const images = list(json.images);
  const missing = new Set<string>();
  const load = (uri: string): Uint8Array | null => {
    if (uri.startsWith("data:")) return decodeDataUri(uri);
    const bytes = resolve(uri);
    if (!bytes) missing.add(uri);
    return bytes;
  };

  // Every buffer's bytes (a meshopt fallback buffer has none, by design, and stays a separate buffer).
  const bufferBytes = buffers.map((buffer) => (isMeshoptFallback(buffer) ? null : typeof buffer.uri === "string" ? load(buffer.uri) : null));
  buffers.forEach((buffer, i) => {
    if (!isMeshoptFallback(buffer) && typeof buffer.uri !== "string") throw new GltfContainerError("A buffer in this .gltf has no file. Export it again as glTF Separate or glTF Embedded.");
    if (bufferBytes[i] && typeof buffer.byteLength === "number" && bufferBytes[i]!.byteLength < buffer.byteLength) {
      throw new GltfContainerError(`${String(buffer.uri)} is shorter than the .gltf says. Add the matching .bin file from the same export.`);
    }
  });
  const imageBytes = images.map((image) => (typeof image.uri === "string" ? load(image.uri) : null));
  if (missing.size > 0) {
    const names = [...missing].map((uri) => decodeURIComponent(uri.split(/[?#]/)[0]));
    throw new GltfContainerError(`This .gltf needs ${names.length === 1 ? "a file" : `${names.length} files`} you did not add: ${names.slice(0, 6).join(", ")}${names.length > 6 ? "…" : ""}. Choose the .gltf together with them, or drop the whole folder.`);
  }

  // One BIN chunk: each data-bearing bufferView's range (and each meshopt stream's range), then each image.
  const parts: Uint8Array[] = [];
  let length = 0;
  const append = (bytes: Uint8Array): number => {
    const at = length;
    parts.push(bytes);
    length = pad4(length + bytes.byteLength);
    if (length > at + bytes.byteLength) parts.push(new Uint8Array(length - at - bytes.byteLength));
    return at;
  };
  const slice = (bufferIndex: number, offset: number, size: number): Uint8Array => {
    const bytes = bufferBytes[bufferIndex];
    if (!bytes || offset + size > bytes.byteLength) throw new GltfContainerError("A buffer view reaches past the end of its buffer. The export looks damaged; try exporting it again.");
    return bytes.subarray(offset, offset + size);
  };

  // New buffer list: 0 = the BIN chunk, then the fallback buffers in their order.
  const bufferMap = new Map<number, number>();
  const kept: Json[] = [{ byteLength: 0 }];
  buffers.forEach((buffer, i) => {
    if (isMeshoptFallback(buffer)) {
      bufferMap.set(i, kept.length);
      kept.push(buffer);
    } else bufferMap.set(i, 0);
  });

  for (const view of bufferViews) {
    const source = Number(view.buffer);
    const meshopt = isObject(view.extensions) && isObject(view.extensions.EXT_meshopt_compression) ? view.extensions.EXT_meshopt_compression : null;
    if (meshopt) {
      const streamBuffer = Number(meshopt.buffer);
      if (bufferBytes[streamBuffer]) {
        meshopt.byteOffset = append(slice(streamBuffer, Number(meshopt.byteOffset ?? 0), Number(meshopt.byteLength)));
        meshopt.buffer = -1 - 0; // marker: the BIN chunk (rewritten below with the buffer remap)
      }
    }
    if (bufferBytes[source]) {
      view.byteOffset = append(slice(source, Number(view.byteOffset ?? 0), Number(view.byteLength)));
      view.buffer = -1 - 0;
    }
  }
  images.forEach((image, i) => {
    const bytes = imageBytes[i];
    if (!bytes) return;
    const mimeType = sniffImageType(bytes) ?? (typeof image.mimeType === "string" ? image.mimeType : MIME_BY_EXTENSION[String(image.uri).split(/[?#]/)[0].split(".").pop()?.toLowerCase() ?? ""]);
    if (!mimeType) throw new GltfContainerError(`${String(image.uri)} is not an image format glTF supports (PNG, JPEG, WebP, AVIF or KTX2).`);
    const index = bufferViews.length;
    bufferViews.push({ buffer: -1, byteOffset: append(bytes), byteLength: bytes.byteLength });
    delete image.uri;
    image.bufferView = index;
    image.mimeType = mimeType;
  });

  // Remap every "buffer" index: -1 is the BIN chunk (0); the rest follow bufferMap. The buffers array is
  // replaced afterwards, so it is skipped. (bufferViews is set first: it now holds the images' new views.)
  json.bufferViews = bufferViews;
  remapIndices(json, "buffer", (index) => (index === -1 ? 0 : bufferMap.get(index) ?? index), json.buffers);
  if (length === 0) throw new GltfContainerError("This .gltf has no geometry or images to pack.");
  const bin = new Uint8Array(length);
  let o = 0;
  for (const part of parts) {
    bin.set(part, o);
    o += part.byteLength;
  }
  kept[0] = { byteLength: bin.byteLength };
  json.buffers = kept;
  return { glb: writeGlb(json, bin), images: images.filter((_, i) => imageBytes[i]).length };
}

/** Read a .glb's JSON and BIN chunks. */
export function readGlbChunks(bytes: Uint8Array): { json: Json; bin: Uint8Array | null } {
  const invalid = () => new GltfContainerError("This file is not a complete GLB 2.0 model. Try exporting it again as GLB.");
  if (bytes.byteLength < 20) throw invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) throw invalid();
  let offset = 12;
  let json: Json | null = null;
  let bin: Uint8Array | null = null;
  while (offset + 8 <= bytes.byteLength) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    if (offset + 8 + length > bytes.byteLength) throw invalid();
    const chunk = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === CHUNK_JSON && !json) json = JSON.parse(new TextDecoder().decode(chunk)) as Json;
    else if (type === CHUNK_BIN && !bin) bin = chunk;
    offset += 8 + length;
  }
  if (!json) throw invalid();
  return { json, bin };
}

export interface UnpackedFile {
  name: string;
  bytes: Uint8Array;
  /** Already compressed (images): store, do not deflate, when zipping. */
  compressed: boolean;
}

/** Split a .glb into a .gltf, its .bin and its images, named after `baseName`. */
export function unpackGlb(glb: Uint8Array, baseName: string): UnpackedFile[] {
  const { json, bin } = readGlbChunks(glb);
  const bufferViews = list(json.bufferViews);
  const images = list(json.images);
  const buffers = list(json.buffers);
  // The BIN chunk is buffer 0 when that buffer has no URI of its own (the GLB rule).
  const inBin = (bufferIndex: unknown) => bin !== null && Number(bufferIndex ?? 0) === 0 && buffers[0] !== undefined && typeof buffers[0].uri !== "string" && !isMeshoptFallback(buffers[0]);
  const used = new Set<string>();
  const unique = (name: string) => {
    let candidate = name;
    for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = name.replace(/(\.[^.]+)$/, `-${n}$1`);
    used.add(candidate.toLowerCase());
    return candidate;
  };
  const gltfName = unique(`${baseName}.gltf`);
  const binName = unique(`${baseName}.bin`);
  const files: UnpackedFile[] = [];

  // Images stored in the BIN chunk become files; their bufferViews leave the document.
  const removed = new Set<number>();
  images.forEach((image, i) => {
    if (typeof image.bufferView !== "number" || !bin) return;
    const view = bufferViews[image.bufferView];
    if (!view || !inBin(view.buffer)) return;
    const start = Number(view.byteOffset ?? 0);
    const bytes = bin.subarray(start, start + Number(view.byteLength));
    const type = sniffImageType(bytes) ?? (typeof image.mimeType === "string" ? image.mimeType : "image/png");
    const stem = typeof image.name === "string" && image.name.trim() ? image.name.trim().replace(/\.[a-z0-9]+$/i, "") : `${baseName}-texture-${i}`;
    const name = unique(`${stem.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || `texture-${i}`}.${EXTENSION_BY_MIME[type] ?? "bin"}`);
    files.push({ name, bytes: bytes.slice(), compressed: true });
    removed.add(image.bufferView);
    delete image.bufferView;
    image.uri = encodeURI(name);
    image.mimeType = type;
  });
  // A bufferView an image used might also be read by something else (never seen, but legal): keep it then.
  const stillUsed = new Set<number>();
  remapIndices(json, "bufferView", (index) => { stillUsed.add(index); return index; }, json.bufferViews);
  for (const index of stillUsed) removed.delete(index);

  // Rebuild the .bin from the bufferViews that stay (and meshopt streams in the BIN chunk), 4-byte aligned.
  const indexMap = new Map<number, number>();
  const keptViews: Json[] = [];
  const parts: Uint8Array[] = [];
  let length = 0;
  const append = (bytes: Uint8Array): number => {
    const at = length;
    parts.push(bytes);
    length = pad4(length + bytes.byteLength);
    if (length > at + bytes.byteLength) parts.push(new Uint8Array(length - at - bytes.byteLength));
    return at;
  };
  bufferViews.forEach((view, i) => {
    if (removed.has(i)) return;
    indexMap.set(i, keptViews.length);
    keptViews.push(view);
    if (inBin(view.buffer) && bin) {
      const start = Number(view.byteOffset ?? 0);
      view.byteOffset = append(bin.subarray(start, start + Number(view.byteLength)));
    }
    const meshopt = isObject(view.extensions) && isObject(view.extensions.EXT_meshopt_compression) ? view.extensions.EXT_meshopt_compression : null;
    if (meshopt && inBin(meshopt.buffer) && bin) {
      const start = Number(meshopt.byteOffset ?? 0);
      meshopt.byteOffset = append(bin.subarray(start, start + Number(meshopt.byteLength)));
    }
  });
  remapIndices(json, "bufferView", (index) => indexMap.get(index) ?? index, json.bufferViews);
  json.bufferViews = keptViews;

  if (inBin(0) && bin) {
    const out = new Uint8Array(length);
    let o = 0;
    for (const part of parts) {
      out.set(part, o);
      o += part.byteLength;
    }
    buffers[0].uri = encodeURI(binName);
    buffers[0].byteLength = out.byteLength;
    files.unshift({ name: binName, bytes: out, compressed: false });
  }
  files.unshift({ name: gltfName, bytes: new TextEncoder().encode(JSON.stringify(json, null, 2)), compressed: false });
  return files;
}

/** The glTF's own references to outside files (buffers and images), for matching dropped files. */
export function externalUris(gltfText: string): string[] {
  try {
    const json = JSON.parse(gltfText) as Json;
    return [...list(json.buffers), ...list(json.images)]
      .map((item) => item.uri)
      .filter((uri): uri is string => typeof uri === "string" && !uri.startsWith("data:"));
  } catch {
    return [];
  }
}

/** Collapse "a/./b/../c" to "a/c". */
function normalizePath(path: string): string {
  const out: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/**
 * Find the file a .gltf's URI points to among the files given: by its path relative to the
 * .gltf, then by the path as written, then by file name alone (people often drop the files without their
 * folders). Case-insensitive, URL-decoded.
 */
export function resolver(gltfPath: string, files: Array<{ path: string; bytes: ArrayBuffer }>): (uri: string) => Uint8Array | null {
  const key = (p: string) => normalizePath(p).toLowerCase();
  const byPath = new Map<string, ArrayBuffer>();
  const byName = new Map<string, ArrayBuffer>();
  for (const file of files) {
    const k = key(file.path);
    byPath.set(k, file.bytes);
    const name = k.split("/").pop() ?? k;
    if (!byName.has(name)) byName.set(name, file.bytes);
  }
  const base = key(gltfPath).split("/").slice(0, -1).join("/");
  return (uri) => {
    let relative = uri.split(/[?#]/)[0];
    try {
      relative = decodeURIComponent(relative);
    } catch {
      /* keep it as written */
    }
    const found = byPath.get(key(base ? `${base}/${relative}` : relative)) ?? byPath.get(key(relative)) ?? byName.get(key(relative).split("/").pop() ?? "");
    return found ? new Uint8Array(found) : null;
  };
}

/** The outside files a .glb refers to (images or buffers by URI, as Kenney's packs ship them), if any. */
export function glbExternalUris(glb: Uint8Array): string[] {
  try {
    const { json } = readGlbChunks(glb);
    return [...list(json.buffers), ...list(json.images)]
      .map((item) => item.uri)
      .filter((uri): uri is string => typeof uri === "string" && !uri.startsWith("data:"));
  } catch {
    return [];
  }
}

/**
 * A .glb that refers to outside files (its texture beside it, as Kenney's packs ship every GLB) made whole:
 * its own BIN chunk and every file it names go into one self-contained .glb, losslessly, by the same packing as
 * a .gltf. `resolve` finds a URI among the files opened with it.
 */
export function packGlbExternals(glb: Uint8Array, resolve: (uri: string) => Uint8Array | null): { glb: Uint8Array; images: number } {
  const { json, bin } = readGlbChunks(glb);
  const BIN = "\u0000glb-bin-chunk";
  const buffers = list(json.buffers);
  if (buffers[0] && typeof buffers[0].uri !== "string" && bin) buffers[0].uri = BIN;
  try {
    return packGltf(JSON.stringify(json), (uri) => (uri === BIN ? bin : resolve(uri)));
  } catch (error) {
    if (error instanceof GltfContainerError) throw new GltfContainerError(error.message.replace(/\.gltf\b/g, ".glb"));
    throw error;
  }
}
