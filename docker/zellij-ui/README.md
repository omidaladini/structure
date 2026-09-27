# Structure's inner Zellij header

This bundled WASI plugin supplies the single-row tabs and non-selectable spacer
panes. It only requests Zellij's application-state read/change permissions to
observe tabs and switch them on clicks. It runs no commands and reads no files.
The image seeds these permissions for this exact bundled plugin path.

`../structure-ui.wasm` is included so normal image builds need no Rust toolchain.
To regenerate it, install Rust with rustup and run from the repository root:

```sh
sh docker/zellij-ui/build.sh
./structure build
python3 cli/test/all-smoke.py
```

The SDK is pinned to match the bundled Zellij version; dependency resolution is
locked in Cargo.lock. The same WASI artifact runs on both images and CPU families.
