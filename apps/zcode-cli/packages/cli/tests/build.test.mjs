import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import {
  assertZodBundleIdentity,
  createZodDedupePlugin,
  readRootPackageVersion,
  readReplayCodec,
  resolveBuildAliases,
  resolveBuildOptions,
  resolveBuildExternal,
} from "../scripts/build.mjs";

test("native replay handles the same bytes as Wasm and rejects malformed input", async (t) => {
  const root = new URL("../../../tools/replay-codec/target/", import.meta.url);
  const path = fileURLToPath(new URL("release/replay_codec.node", root));
  const { existsSync } = await import("node:fs");
  if (!existsSync(path)) return t.skip("no native replay module");
  const { createRequire } = await import("node:module");
  const native = createRequire(import.meta.url)(path);
  const wasm = await readFile(new URL("wasm32-unknown-unknown/release/replay_codec.wasm", root));
  const { exports: codec } = new WebAssembly.Instance(new WebAssembly.Module(wasm));
  const data = Buffer.alloc(8192);
  const shared = Buffer.from(codec.memory.buffer, codec.buffer(), data.length);
  assert.equal(native.compressPreview(Buffer.alloc(2), 10), 0);
  assert.equal(native.expandPreview(data, 0, 5), 0);
  assert.equal(native.compressPreview(data, 8193), 0);
  assert.equal(native.expandPreview(data, 8192, 8193), 0);
  const original = Buffer.from("文😀\ud800".repeat(1024), "utf16le");
  original.copy(data);
  const packed = native.compressPreview(data, original.length);
  assert.ok(packed > 0 && packed < original.length);
  data.copy(shared, 0, 0, packed);
  assert.equal(codec.unpack(packed, original.length), original.length);
  assert.deepEqual(shared, original);
  const length = codec.pack(original.length);
  shared.copy(data, 0, 0, length);
  assert.equal(native.expandPreview(data, length, original.length), original.length);
  assert.deepEqual(data, original);

  // 同一投影分别走原生、Wasm 及原生加载失败的降级路径。
  const output = await build({
    entryPoints: [
      fileURLToPath(
        new URL(
          "../../bootstrap/src/zcode-protocol-v4/materialization/replay-preview.ts",
          import.meta.url,
        ),
      ),
    ],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
  });
  for (const mode of ["native", "wasm", "unavailable"]) {
    let used = 0;
    const module = { exports: {} };
    runInNewContext(output.outputFiles[0].text, {
      module,
      require: createRequire(import.meta.url),
      __ZCODE_REPLAY_CODEC__: wasm.toString("base64"),
      __ZCODE_NATIVE_REPLAY__:
        mode === "wasm"
          ? undefined
          : () => {
              if (mode === "unavailable") throw new Error("missing addon");
              return {
                ...native,
                compressPreview(...args) {
                  used++;
                  return native.compressPreview(...args);
                },
              };
            },
    });
    const { retainReplayDeltas, readReplayDeltas } = module.exports;
    const fullText = original.toString("utf16le");
    const deltas = [
      {
        op: "row.upserted",
        row: {
          kind: "toolCall",
          toolName: "Bash",
          outputPreview: { fullText, text: fullText.slice(-107) },
        },
      },
    ];
    const entry = retainReplayDeltas(deltas);
    assert.ok(entry.packed?.length > 0);
    assert.equal(used, mode === "native" ? 1 : 0);
    const log = [{ seq: 1, deltas: entry }];
    assert.equal(JSON.stringify(readReplayDeltas(log, 0)), JSON.stringify(deltas));
    for (const path of ["text", "inputText", "output.text", "summaryText"]) {
      const append = fullText.slice(1);
      const chunk = { op: "row.delta", rowId: 42, path, append };
      const changes = [Object.freeze(chunk), { op: "row.removed", fromRowId: 44 }];
      const retained = retainReplayDeltas(changes);
      assert.ok(retained.packed?.length > 0);
      const replay = [{ seq: 2, deltas: retained }];
      assert.equal(JSON.stringify(readReplayDeltas(replay, 1)), JSON.stringify(changes));
      assert.equal(JSON.stringify(readReplayDeltas(replay, 2)), "[]");
      retained.packed.fill(0);
      assert.equal(readReplayDeltas(replay, 1), null);
    }
    for (const size of [0, 17, 1023, 4097]) {
      const raw = [{ op: "row.delta", rowId: 1, path: "text", append: "x".repeat(size) }];
      assert.equal(retainReplayDeltas(raw), raw);
    }
    entry.packed.fill(0);
    assert.equal(readReplayDeltas(log, 0), null);
  }
});

test("CLI build can run without a Rust toolchain or a replay module", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zcode-no-replay-"));
  try {
    assert.equal(await readReplayCodec(directory), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function withZodFixture(run) {
  const directory = await mkdtemp(join(tmpdir(), "zcode-zod-bundle-"));
  try {
    for (const [consumer, version] of [
      ["first", "4.6.5"],
      ["second", "4.6.5"],
      ["legacy", "3.25.76"],
    ]) {
      const packageRoot = join(directory, consumer, "node_modules", "zod");
      await mkdir(packageRoot, { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify({
          name: "zod",
          version,
          type: "module",
          exports: {
            ".": { import: "./index.js", require: "./index.cjs" },
            "./v3": "./v3.js",
          },
        }),
      );
      await writeFile(
        join(packageRoot, "index.js"),
        `export const schema = {version: ${JSON.stringify(version)}, format: "esm"};`,
      );
      await writeFile(
        join(packageRoot, "index.cjs"),
        `exports.schema = {version: ${JSON.stringify(version)}, format: "cjs"};`,
      );
      await writeFile(join(packageRoot, "v3.js"), 'export const schema = {format: "compat-v3"};');
      await writeFile(
        join(directory, consumer, "entry.mjs"),
        'export {schema} from "zod"; export {schema as compat} from "zod/v3";',
      );
      await writeFile(join(directory, consumer, "entry.cjs"), 'module.exports = require("zod");');
    }
    const entry = join(directory, "entry.mjs");
    await writeFile(
      entry,
      `
      import {schema as first, compat as firstCompat} from "./first/entry.mjs";
      import {schema as second, compat as secondCompat} from "./second/entry.mjs";
      import {schema as legacy} from "./legacy/entry.mjs";
      import cjsFirst from "./first/entry.cjs";
      import cjsSecond from "./second/entry.cjs";
      export {first, second, legacy, firstCompat, secondCompat, cjsFirst, cjsSecond};
    `,
    );
    const options = {
      absWorkingDir: directory,
      entryPoints: [entry],
      bundle: true,
      write: false,
      metafile: true,
      platform: "node",
      format: "cjs",
      logLevel: "silent",
    };
    await run({ directory, options });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("Zod dedupe shares equal versions while preserving majors, subpaths and export conditions", async () => {
  await withZodFixture(async ({ options }) => {
    const result = await build({
      ...options,
      plugins: [createZodDedupePlugin({ expectedV4Version: "4.6.5" })],
    });
    const context = { module: { exports: {} } };
    runInNewContext(result.outputFiles[0].text, context);
    const { first, second, legacy, firstCompat, secondCompat, cjsFirst, cjsSecond } =
      context.module.exports;
    assert.equal(first, second);
    assert.equal(firstCompat, secondCompat);
    assert.equal(firstCompat.format, "compat-v3");
    assert.notEqual(first, firstCompat);
    assert.notEqual(first, legacy);
    assert.equal(legacy.version, "3.25.76");
    assert.equal(cjsFirst.schema, cjsSecond.schema);
    assert.notEqual(first, cjsFirst.schema);
    assert.equal(first.format, "esm");
    assert.equal(cjsFirst.schema.format, "cjs");
  });
});

test("Zod metafile gate rejects duplicate physical packages even when versions match", async () => {
  await withZodFixture(async ({ directory, options }) => {
    const result = await build(options);
    await assert.rejects(
      assertZodBundleIdentity(result.metafile, {
        workingDirectory: directory,
        expectedV4Version: "4.6.5",
      }),
      /Duplicate Zod 4\.6\.5/,
    );
  });
});

test("Zod bundle rejects an unexpected v4 version without rewriting it across versions", async () => {
  await withZodFixture(async ({ options }) => {
    await assert.rejects(
      build({ ...options, plugins: [createZodDedupePlugin({ expectedV4Version: "4.4.3" })] }),
      /Expected Zod v4 4\.4\.3/,
    );
  });
});

test("Zod resolver preserves missing-export failures", async () => {
  await withZodFixture(async ({ directory, options }) => {
    await writeFile(join(directory, "first", "entry.mjs"), 'export * from "zod/not-exported";');
    await assert.rejects(
      build({ ...options, plugins: [createZodDedupePlugin({ expectedV4Version: "4.6.5" })] }),
      /zod\/not-exported/,
    );
  });
});

test("reads CLI build version from the repository root package", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zcode-root-version-"));

  try {
    await mkdir(join(directory, "packages", "cli"), {
      recursive: true,
    });
    await writeFile(join(directory, "package.json"), JSON.stringify({ version: "9.8.7" }));
    await writeFile(
      join(directory, "packages", "cli", "package.json"),
      JSON.stringify({ version: "1.2.3" }),
    );

    assert.equal(
      await readRootPackageVersion({
        root: directory,
      }),
      "9.8.7",
    );
  } finally {
    await rm(directory, {
      force: true,
      recursive: true,
    });
  }
});

test("rejects missing root package versions during CLI builds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zcode-root-version-"));

  try {
    await writeFile(join(directory, "package.json"), JSON.stringify({ name: "zcode-cli" }));

    await assert.rejects(
      readRootPackageVersion({
        root: directory,
      }),
      /Root package\.json must define a non-empty string version/,
    );
  } finally {
    await rm(directory, {
      force: true,
      recursive: true,
    });
  }
});

test("desktop agent builds minify the app-facing JS bundle", () => {
  assert.deepEqual(resolveBuildOptions([]), {
    minify: false,
    sourcemap: true,
  });
  assert.deepEqual(resolveBuildOptions(["--desktop-agent"]), {
    minify: true,
    sourcemap: false,
  });
  assert.deepEqual(resolveBuildOptions(["--desktop-agent"], { ZCODE_E2E_COVERAGE: "1" }), {
    minify: false,
    sourcemap: true,
  });
});

test("CLI bundle externalizes native koffi so esbuild does not parse platform .node files", () => {
  assert.ok(resolveBuildExternal().includes("koffi"));
});

test("every shared package export has an exact build alias, including SQLite migrations", async () => {
  const shared = JSON.parse(
    await readFile(new URL("../../../../../packages/shared/package.json", import.meta.url), "utf8"),
  );
  const rootDirectory = resolve("/repo/apps/zcode-cli");
  const aliases = resolveBuildAliases({ rootDirectory });
  for (const [subpath, target] of Object.entries(shared.exports)) {
    const name = subpath === "." ? "@zcode/shared" : `@zcode/shared/${subpath.slice(2)}`;
    assert.equal(aliases[name], resolve(rootDirectory, "../../packages/shared", target));
    if (subpath !== ".")
      assert.ok(Object.keys(aliases).indexOf(name) < Object.keys(aliases).indexOf("@zcode/shared"));
  }
});

test("CLI bundles session migrations through the shared sqlite subpath", async () => {
  const result = await build({
    entryPoints: [
      fileURLToPath(
        new URL("../../adapters/src/storage/session-store/migration-runner.ts", import.meta.url),
      ),
    ],
    alias: resolveBuildAliases(),
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    metafile: true,
    logLevel: "silent",
  });

  assert.equal(
    Object.keys(result.metafile.inputs).filter((path) =>
      path.endsWith("/shared/src/sqlite-migrations/index.ts"),
    ).length,
    1,
  );
  assert.ok(
    Object.values(result.metafile.outputs).every((output) =>
      output.imports.every((entry) => entry.path !== "@zcode/shared/sqlite-migrations"),
    ),
  );
});

test("built CLI embeds the compact registry without a runtime Fig dependency", async (t) => {
  let bundle;
  try {
    bundle = await readFile(new URL("../dist/zcode.cjs", import.meta.url), "utf8");
  } catch {
    t.skip("build the CLI before running the bundle content gate");
    return;
  }

  assert.match(bundle, /"@commercelayer\/cli"\s*:/);
  assert.match(bundle, /(?:"git"|git)\s*:\s*\[\["git"\]/);
  assert.doesNotMatch(bundle, /node_modules\/@withfig\/autocomplete/);
  assert.doesNotMatch(bundle, /@withfig\/autocomplete\/build/);
});

test("request security subpath bundles through its edition entry", async () => {
  const result = await build({
    stdin: {
      contents: 'import * as security from "@zcode/shared/request-security"; export { security };',
      resolveDir: resolve(import.meta.dirname, ".."),
    },
    alias: resolveBuildAliases(),
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    metafile: true,
  });
  assert.ok(
    Object.keys(result.metafile.inputs).some((path) =>
      path.endsWith("shared/src/request-security-edition/index.ts"),
    ),
  );
});

test("CLI leaves system keyring native loading to the runtime", () => {
  assert.ok(resolveBuildExternal().includes("@napi-rs/keyring"));
});
