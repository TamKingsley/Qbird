# Third-Party Notices

Qbird itself is licensed under the [Apache License 2.0](LICENSE). The components
listed below are third-party open-source software and remain under their own
licenses and copyrights. This file is a human-readable summary; the complete
transitive dependency lists are pinned in `pnpm-lock.yaml` and
`src-tauri/Cargo.lock`.

## Frontend runtime dependencies

| Component                   | Version | License           | Source                                          |
| --------------------------- | ------- | ----------------- | ----------------------------------------------- |
| `@tauri-apps/api`           | 2.12.5  | Apache-2.0 OR MIT | https://github.com/tauri-apps/tauri             |
| `@tauri-apps/plugin-dialog` | 2.8.4   | MIT OR Apache-2.0 | https://github.com/tauri-apps/plugins-workspace |

HEIC/HEIF images are decoded by the pure-Rust `heifer` crate (listed below);
no WebAssembly or native HEIC codec is bundled.

## Direct Rust dependencies

| Component                      | Version           | License                  | Source                                          |
| ------------------------------ | ----------------- | ------------------------ | ----------------------------------------------- |
| Tauri                          | 2.12.7            | Apache-2.0 OR MIT        | https://github.com/tauri-apps/tauri             |
| `tauri-plugin-dialog`          | 2.8.4             | Apache-2.0 OR MIT        | https://github.com/tauri-apps/plugins-workspace |
| `tauri-plugin-single-instance` | 2.5.5             | Apache-2.0 OR MIT        | https://github.com/tauri-apps/plugins-workspace |
| `rusqlite` / SQLite            | 0.43.0            | MIT / Public Domain      | https://github.com/rusqlite/rusqlite            |
| `ring`                         | 0.17.14           | Apache-2.0 AND ISC       | https://github.com/briansmith/ring              |
| `rustls`                       | 0.23.46           | Apache-2.0 OR ISC OR MIT | https://github.com/rustls/rustls                |
| `rcgen`                        | 0.14.10           | MIT OR Apache-2.0        | https://github.com/rustls/rcgen                 |
| `x509-parser`                  | 0.18.1            | MIT OR Apache-2.0        | https://github.com/rusticata/x509-parser        |
| `mdns-sd`                      | 0.22.0            | Apache-2.0 OR MIT        | https://github.com/keepsimple1/mdns-sd          |
| `heifer`                       | 0.9.1             | MIT OR Apache-2.0        | https://github.com/harpelm/Heifer               |
| `image`                        | 0.25.10           | MIT OR Apache-2.0        | https://github.com/image-rs/image               |
| `zip`                          | 9.9.0             | MIT                      | https://github.com/zip-rs/zip2                  |
| `serde` / `serde_json`         | 1.0.229 / 1.0.154 | MIT OR Apache-2.0        | https://github.com/serde-rs/serde               |
| `sha2`                         | 0.11.1            | MIT OR Apache-2.0        | https://github.com/RustCrypto/hashes            |
| `chrono`                       | 0.4.45            | MIT OR Apache-2.0        | https://github.com/chronotope/chrono            |
| `zeroize`                      | 1.9.2             | Apache-2.0 OR MIT        | https://github.com/RustCrypto/utils             |
| `windows-sys`                  | 0.61.2            | MIT OR Apache-2.0        | https://github.com/microsoft/windows-rs         |

Transitive Rust dependencies include a small number of MPL-2.0 crates (for
example `cssparser`, `selectors`, `option-ext`). They are used unmodified;
their source is available from https://crates.io/.

## Notes

- Qbird's own source remains under Apache-2.0. Including these notices does not
  change or weaken that license.
- The in-app copy (About → Third-party notices and the version dialog) shows the
  same information and can be updated together with `src/third_party_notices.ts`.
