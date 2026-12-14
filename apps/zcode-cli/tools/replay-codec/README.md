# Optional Rust replay compression

From this directory, run these commands before building the CLI.

```sh
rustup target add wasm32-unknown-unknown
cargo test --locked -j 1
cargo build --locked --release --target wasm32-unknown-unknown -j 1
```

The CLI build embeds the local WebAssembly module and its LZ4 notice.
Rebuild the module after changing Rust sources. Run `cargo clean` in this
directory and rebuild the CLI to return to uncompressed replay.
Without this artifact, normal Node builds need no Rust installation.

Run the publisher tests after building the module to include both Rust
reconnect tests. Only retained previews are encoded. No data is persisted.
Each synchronous call uses the same scratch space for at most 4096 UTF-16
code units. Lengths at the Wasm boundary are bytes. Zero signals failure.
The caller copies each compressed result before the next call and checks
the decompressed length and CRC before use.
