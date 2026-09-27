#!/bin/sh
set -eu
ui_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
rustup target add wasm32-wasip1
cargo build --locked --release --target wasm32-wasip1 --manifest-path "$ui_dir/Cargo.toml"
cp "${CARGO_TARGET_DIR:-$ui_dir/target}/wasm32-wasip1/release/structure-ui.wasm" "$ui_dir/../structure-ui.wasm"
