#!/usr/bin/env -S npx tsx
import { writeFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { parseArgs } from "node:util";
import { toVrm } from "./index.ts";

const HELP = `fbx-to-vrm: a rigged FBX, GLB or glTF character becomes a VRM avatar.

  npx tsx src/cli.ts <file> [options]

  --out <file>       where to write it (the model's name with .vrm)
  --vrm <0|1>        the VRM version: 0 for VRM 0.x (the default, read by every app), 1 for VRM 1.0
  --name <text>      the avatar's name as VRM apps list it
  --author <text>    who made it
  --toon             shade it like an anime character
`;

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" }, vrm: { type: "string", default: "0" }, name: { type: "string" }, author: { type: "string" }, toon: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  const file = positionals[0];
  if (values.help || !file) { console.log(HELP); process.exit(values.help ? 0 : 1); }
  if (values.vrm !== "0" && values.vrm !== "1") throw new Error("--vrm is 0 (VRM 0.x) or 1 (VRM 1.0).");
  const out = values.out ?? `${basename(file, extname(file))}.vrm`, made = await toVrm(file, { version: values.vrm, name: values.name, author: values.author, toon: values.toon });
  await writeFile(out, made.bytes);
  console.log(`${out}: VRM ${values.vrm === "0" ? "0.x" : "1.0"}, ${made.bones} humanoid bones${made.fingers ? " with fingers" : ""}, ${made.heightM.toFixed(2)} m tall, ${made.triangles.toLocaleString("en-US")} triangles, ${(made.bytes.length / 1e6).toFixed(1)} MB`);
  console.log(`expressions: ${made.expressions.length ? made.expressions.join(", ") : "none (the model has no face shapes)"}`);
  if (made.springs) console.log(`hair and clothes that sway: ${made.springs}`);
  for (const note of made.notes) console.log(`- ${note}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
