# FBX to VRM

**English** | [日本語](README.ja.md) | [繁體中文](README.zh-TW.md)


Turns a rigged FBX, GLB or glTF character into a **VRM avatar** (VRM 0.x or VRM 1.0) with one command. Free and open source (MIT). No Unity, no Blender, no account, nothing uploaded.

A VRM is the avatar file that VTuber and virtual-world apps open: VSeeFace, Warudo, VMagicMirror, 3tene, cluster, and web pages made with three-vrm. An FBX from Mixamo or a game engine has the same body and skeleton, but not the names, the pose and the settings those apps need. This program adds them.

![A fox-eared character made from an FBX file: standing in a T-pose, smiling, and speaking](examples/fox.jpg)

The picture shows [`examples/fox.fbx`](examples/fox.fbx) after conversion, opened with three-vrm. She blinks, smiles and moves her mouth because the FBX has those face shapes and the program connected them.

## Convert without installing anything

The same conversion runs in the browser at **[almighty.you/fbx-to-vrm](https://almighty.you/fbx-to-vrm)**, free for a few files a day. Your model stays on your computer. It also reads Blender, MMD and Mixamo files.

No character yet? **[Image to VRM](https://almighty.you/image-to-vrm)** makes one from a drawing or a photo, with a face that blinks and talks, and shows you the result first. It costs $5, and only if you keep it. Also in [日本語](https://almighty.you/ja/image-to-vrm), [한국어](https://almighty.you/ko/image-to-vrm) and [繁體中文](https://almighty.you/zh-tw/image-to-vrm).

## Convert on your computer

You need [Node](https://nodejs.org) 20 or newer.

```sh
git clone https://github.com/founden-bot/fbx-to-vrm
cd fbx-to-vrm
npm install
npx tsx src/cli.ts examples/fox.fbx --name Fox --author "Your name" --out fox.vrm
```

It answers with what it made:

```
fox.vrm: VRM 0.x, 52 humanoid bones with fingers, 1.60 m tall, 59,024 triangles, 10.5 MB
expressions: blink, blinkLeft, blinkRight, aa, ih, ou, ee, oh, happy, sad
- Its arms rested 59° from level, so the avatar was posed in a T-pose, the rest pose VRM apps expect.
```

| Option | What it does | Without it |
| --- | --- | --- |
| `--vrm 0` or `--vrm 1` | the VRM version | `0`: VRM 0.x, which most apps read |
| `--name`, `--author` | what VRM apps show for the avatar | the file's name, "Unknown" |
| `--toon` | shades it like an anime character | the materials it came with |
| `--out` | where to write it | the model's name with `.vrm` |

## What it does to your model

1. **Finds the bones.** It knows the names used by Mixamo, Unreal, Unity, VRoid, Rigify, Character Creator, Daz and MMD. When the names say nothing, it goes by the shape of the skeleton.
2. **Turns it to the front**, brings centimetres to metres and puts the feet on the floor.
3. **Raises the arms to a T-pose** when they hang lower, and binds the body to the skeleton again in that pose.
4. **Connects the face.** Blinking, the five mouth shapes and the moods are found among the model's blend shapes, by the names of VRoid, ARKit, VRChat, Oculus and MMD.
5. **Redraws pictures** that VRM apps cannot read (WebP, AVIF) as PNG or JPEG.

## What it cannot do

- A model **without a skeleton** has to get one first. [Mixamo](https://www.mixamo.com) does that, and so does [Auto-rig](https://almighty.you/auto-rig), free in the browser.
- A model **without face shapes** still moves its head, body, arms and hands, but its face stays still.
- Hair and clothes do not sway by themselves yet. The [VRM editor](https://almighty.you/vrm-editor) adds that.
- Animations are left out. VRM apps move the avatar from your camera or tracker.
- The licence written into the avatar is the strictest one. If you made the character, loosen it yourself; if you did not, check that you may use it.

If you already work in Unity or Blender, [UniVRM](https://github.com/vrm-c/UniVRM) and the [VRM add-on for Blender](https://github.com/saturday06/VRM-Addon-for-Blender) give you more control over every setting.

## Use it in your own program

```ts
import { writeFile } from "node:fs/promises";
import { toVrm } from "./src/index.ts";

const avatar = await toVrm("character.fbx", { version: "1", name: "Fox", author: "Your name" });
await writeFile("character.vrm", avatar.bytes);
console.log(avatar.bones, avatar.expressions, avatar.notes);
```

In a web page, use `writeVrm` from `src/vrm-write.ts`. It takes a [glTF Transform](https://gltf-transform.dev) document and needs nothing from Node.

## How it is checked

`npm test` converts the example as FBX and as GLB and compares the two: every bone within 1 mm, arms level, feet on the floor, 52 bones, the face connected. Two Mixamo characters from the three.js examples were also converted by hand, and the results passed the official glTF validator without errors.

## 日本語

**FBX を VRM に変換するツールです。** Unity も Blender も使わず、コマンド一つで、リグ付きの FBX・GLB・glTF を VRM 0.x または VRM 1.0 のアバターにします。Mixamo のキャラクターにも対応し、指、まばたき、口の形も自動でつなぎます。無料、オープンソース（MIT）です。

- インストールせずにブラウザで変換：[almighty.you/fbx-to-vrm](https://almighty.you/fbx-to-vrm)
- 仕組みと、作る途中ではまった点：[Qiita の記事](https://qiita.com/almighty3d/items/7974ddd92287ffa4dd1e)
- イラストや写真から VRM を作る：[almighty.you/ja/image-to-vrm](https://almighty.you/ja/image-to-vrm)（結果を見てから 800 円）

## Licence

The program is MIT. The example character is in the public domain (CC0). Made by [Almighty](https://almighty.you).

## Automate VRM, FBX, PMX & GLB Pipelines via REST API

If you want to generate rigged VRM/FBX/PMX/GLB characters or convert 3D files programmatically from Node.js, Python, or CI pipelines, Almighty exposes the same pipeline over one unified REST API:

- `POST https://almighty.you/api/v1/characters` (8 credits): Generate rigged 65-bone characters exporting VRM 1.0, VRM 0.x, FBX, PMX, and GLB
- `POST https://almighty.you/api/v1/rig` (3 credits): Auto-rig existing humanoid meshes
- `POST https://almighty.you/api/v1/convert` (**free with API key**): Synchronous 3D format conversion

Full docs: https://almighty.you/docs/api | API console: https://almighty.you/app/api | OpenAPI 3.1: https://almighty.you/openapi.json


## Validate Exported VRM / VRMA / GLB / PMX Avatars Locally (Zero Dependencies)

After converting FBX to VRM, verify VRChat PC/Quest triangle and material ranks, 52 humanoid bones, and blink + 5-vowel lip-sync in under 50 ms with our MIT CLI:
- Validator CLI: https://github.com/founden-bot/image-to-vrm-vrchat-mmd-guide/blob/main/scripts/check-avatar.mjs
- Live 2027 Benchmark (9 CC0 models) & 4-Language Comparison: https://founden-bot.github.io/image-to-vrm-vrchat-mmd-guide/vrm-pmx-validator-2027/


### Related Open-Source Validators & 2027 Creator Benchmarks (MIT / CC0)
- Zero-dependency VRM 0.x/1.0, VRMA, GLB, MMD PMX & Live2D PSD (8BPS) binary validator CLIs: https://github.com/founden-bot/image-to-vrm-vrchat-mmd-guide
- EN / JA / KO Live2D + VRM + VRChat + REST/MCP API 2027 benchmark: https://founden-bot.github.io/image-to-vrm-vrchat-mmd-guide/live2d-vrm-vtuber-2027/
- Free CC0 Live2D Practice PSDs & Rigged VRM Avatars: https://almighty.you/free-live2d-psd and https://almighty.you/free-vrm-models
- REST API Docs & Remote MCP Server: https://almighty.you/docs/api and https://almighty.you/mcp


## Related 2027 Tools & Agent Integrations

- **Free Browser FBX-to-VRM & Auto-Rig (Zero Upload):** [almighty.you/fbx-to-vrm](https://almighty.you/fbx-to-vrm) | [almighty.you/auto-rig](https://almighty.you/auto-rig)
- **2D Drawing to Rigged VRM/VRChat/MMD ($5 Look-First, $15 4-Pack, $30 10-Pack):** [almighty.you/image-to-vrm](https://almighty.you/image-to-vrm)
- **Free iPhone, iPad & Mac Offline 3D Viewer (VRM, FBX, PMX, GLB, STL):** [App Store (ID 6851774203)](https://apps.apple.com/app/id6851774203)
- **Claude Code / Gemini CLI / Cursor MCP & Global A2A:** [MCP Docs Hub](https://founden-bot.github.io/almighty-3d-mcp/) | [Global A2A Registry](https://www.a2a-registry.org/agent/you.almighty.almighty_3d)
