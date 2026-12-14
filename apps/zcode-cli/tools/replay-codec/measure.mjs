// Run one case per fresh Node process, with --expose-gc. No application profile is opened.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  readReplayDeltas,
  retainReplayDeltas,
} from "../../packages/bootstrap/src/zcode-protocol-v4/materialization/replay-preview.ts";

const mode = process.argv[2];
assert.ok(["plain", "wasm", "native"].includes(mode));
const wasm = readFileSync(
  new URL("target/wasm32-unknown-unknown/release/replay_codec.wasm", import.meta.url),
);
if (mode !== "plain") globalThis.__ZCODE_REPLAY_CODEC__ = wasm.toString("base64");
let calls = 0;
if (mode === "native") {
  globalThis.__ZCODE_NATIVE_REPLAY__ = () => {
    const addon = createRequire(import.meta.url)("./target/release/replay_codec.node");
    return {
      compressPreview(data, length) {
        calls++;
        return addon.compressPreview(data, length);
      },
      expandPreview: addon.expandPreview,
    };
  };
}

function preview(seq) {
  const fullText = Buffer.from(("step " + seq + " ✓\n").repeat(400).slice(0, 3000)).toString();
  return [
    {
      op: "row.upserted",
      row: {
        kind: "toolCall",
        toolName: "Bash",
        outputPreview: { fullText, text: fullText.slice(-128) },
      },
    },
  ];
}

function sample() {
  global.gc();
  global.gc();
  const { heapUsed, external, rss } = process.memoryUsage();
  return { bytes: heapUsed + external, rss };
}

const before = sample();
const start = performance.now();
const log = Array.from({ length: 900 }, (_, i) => ({
  seq: i + 1,
  deltas: retainReplayDeltas(preview(i + 1)),
}));
const elapsed = performance.now() - start;
const after = sample();
assert.equal(calls, mode === "native" ? log.length : 0);
assert.equal(log.filter((e) => e.deltas.packed).length, mode === "plain" ? 0 : log.length);
const restored = readReplayDeltas(log, 0);
assert.equal(restored.length, log.length);
for (const { seq } of log) assert.deepEqual(restored[seq - 1], preview(seq)[0]);
console.log(
  "Replay sample",
  mode,
  "retainedKiB",
  Math.round((after.bytes - before.bytes) / 1024),
  "rssDeltaKiB",
  Math.round((after.rss - before.rss) / 1024),
  "retainMs",
  elapsed.toFixed(1),
);
