import { Buffer } from "node:buffer";
import { crc32 } from "node:zlib";
import type { ConversationDelta, ToolCallRow } from "@zcode/shared/zcode-protocol-v4";

declare const __ZCODE_REPLAY_CODEC__: string | undefined;
type NativeCodec = {
  compressPreview(data: Buffer, length: number): number;
  expandPreview(data: Buffer, length: number, expected: number): number;
};
declare const __ZCODE_NATIVE_REPLAY__: (() => NativeCodec) | undefined;
type Codec = {
  memory: { buffer: ArrayBuffer };
  buffer(): number;
  pack(length: number): number;
  unpack(length: number, expected: number): number;
};
let codec: Codec | null | undefined;
const MIN_CHARS = 1024;
const MAX_CHARS = 4096;
const CODE_UNIT_BYTES = 2;
const MAX_PACKED_RATIO = 0.75;

function createCodec(wasm: string): Codec {
  if (typeof __ZCODE_NATIVE_REPLAY__ === "function") {
    try {
      const native = __ZCODE_NATIVE_REPLAY__();
      const memory = { buffer: new ArrayBuffer(MAX_CHARS * CODE_UNIT_BYTES) };
      const data = Buffer.from(memory.buffer);
      if (
        typeof native.compressPreview === "function" &&
        typeof native.expandPreview === "function"
      ) {
        return {
          memory,
          buffer: () => 0,
          pack: (length) => native.compressPreview(data, length),
          unpack: (length, expected) => native.expandPreview(data, length, expected),
        };
      }
    } catch {
      // 架构不匹配或宿主禁用原生扩展时，已有 Wasm 仍可处理续传。
    }
  }
  const module = new WebAssembly.Module(Buffer.from(wasm, "base64"));
  return new WebAssembly.Instance(module).exports as unknown as Codec;
}

type PackedPreview = {
  row: ToolCallRow;
  rest: ConversationDelta[];
  packed: Uint8Array;
  checksum: number;
  length: number;
  shortLength: number;
};
export type ReplayDeltas = ConversationDelta[] | PackedPreview;

// 小块、非尾缀短预览和未带 Rust 的构建保持原引用。仅日志副本允许替换正文。
export function retainReplayDeltas(deltas: ConversationDelta[]): ReplayDeltas {
  const first = deltas[0];
  if (first?.op !== "row.upserted" || first.row.kind !== "toolCall") return deltas;
  const row = first.row;
  if (row.toolName !== "Bash") return deltas;
  const preview = row.outputPreview;
  if (!preview || typeof __ZCODE_REPLAY_CODEC__ !== "string" || codec === null) return deltas;
  const { fullText, text } = preview;
  if (fullText.length < MIN_CHARS || fullText.length > MAX_CHARS || !fullText.endsWith(text)) {
    return deltas;
  }
  try {
    if (!codec) {
      codec = createCodec(__ZCODE_REPLAY_CODEC__);
    }
    const offset = codec.buffer();
    const length = fullText.length * CODE_UNIT_BYTES;
    // 切片可能恰好打断代理对。按 UTF-16 码元保存，避免 UTF-8 转换插入替换字符。
    const raw = Buffer.from(codec.memory.buffer, offset, length);
    raw.write(fullText, "utf16le");
    const checksum = crc32(raw);
    const size = codec.pack(length);
    // V8 的 Latin-1 串每字符只占一字节，保守计费并给元数据留余量。
    if (!size || size > fullText.length * MAX_PACKED_RATIO) return deltas;
    return {
      row: { ...row, outputPreview: { ...preview, fullText: "", text: "" } },
      rest: deltas.slice(1),
      packed: new Uint8Array(codec.memory.buffer, offset, size).slice(),
      checksum,
      length,
      shortLength: text.length,
    };
  } catch {
    // 宿主禁用 Wasm 或无法分配内存时，不让可选优化打断在线推送。
    codec = null;
    return deltas;
  }
}

function restore(entry: PackedPreview): ConversationDelta | null {
  if (!codec || !entry.row.outputPreview) return null;
  try {
    const offset = codec.buffer();
    new Uint8Array(codec.memory.buffer, offset, entry.packed.length).set(entry.packed);
    if (codec.unpack(entry.packed.length, entry.length) !== entry.length) return null;
    const raw = Buffer.from(codec.memory.buffer, offset, entry.length);
    if (crc32(raw) !== entry.checksum) return null;
    const fullText = raw.toString("utf16le");
    const text = fullText.slice(fullText.length - entry.shortLength);
    const outputPreview = { ...entry.row.outputPreview, fullText, text };
    return { op: "row.upserted", row: { ...entry.row, outputPreview } };
  } catch {
    return null;
  }
}

export function readReplayDeltas(
  log: readonly { seq: number; deltas: ReplayDeltas }[],
  after: number,
): ConversationDelta[] | null {
  const result: ConversationDelta[] = [];
  for (const { seq, deltas } of log) {
    if (seq <= after) continue;
    if (!Array.isArray(deltas)) {
      const first = restore(deltas);
      if (!first) return null;
      result.push(first);
    }
    for (const delta of Array.isArray(deltas) ? deltas : deltas.rest) result.push(delta);
  }
  return result;
}
