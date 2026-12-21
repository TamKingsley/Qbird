/// Third-party runtime components shown in the About page and version dialog.
/// Versions match package.json and src-tauri/Cargo.toml at release time; the
/// authoritative full lists are pnpm-lock.yaml and src-tauri/Cargo.lock.
export interface ThirdPartyNotice {
  name: string;
  version: string;
  license: string;
  url: string;
  noteKey?: string;
}

export interface ThirdPartyGroup {
  titleKey: string;
  entries: ThirdPartyNotice[];
}

export const THIRD_PARTY_GROUPS: ThirdPartyGroup[] = [
  {
    titleKey: "thirdParty.frontend",
    entries: [
      {
        name: "@tauri-apps/api",
        version: "2.12.5",
        license: "Apache-2.0 OR MIT",
        url: "https://github.com/tauri-apps/tauri",
      },
      {
        name: "@tauri-apps/plugin-dialog",
        version: "2.8.4",
        license: "MIT OR Apache-2.0",
        url: "https://github.com/tauri-apps/plugins-workspace",
      },
    ],
  },
  {
    titleKey: "thirdParty.rust",
    entries: [
      {
        name: "Tauri",
        version: "2.12.7",
        license: "Apache-2.0 OR MIT",
        url: "https://github.com/tauri-apps/tauri",
      },
      {
        name: "tauri-plugin-dialog",
        version: "2.8.4",
        license: "Apache-2.0 OR MIT",
        url: "https://github.com/tauri-apps/plugins-workspace",
      },
      {
        name: "tauri-plugin-single-instance",
        version: "2.5.5",
        license: "Apache-2.0 OR MIT",
        url: "https://github.com/tauri-apps/plugins-workspace",
      },
      {
        name: "rusqlite / SQLite",
        version: "0.43.0",
        license: "MIT / Public Domain",
        url: "https://github.com/rusqlite/rusqlite",
      },
      {
        name: "ring",
        version: "0.17.14",
        license: "Apache-2.0 AND ISC",
        url: "https://github.com/briansmith/ring",
      },
      {
        name: "rustls",
        version: "0.23.46",
        license: "Apache-2.0 OR ISC OR MIT",
        url: "https://github.com/rustls/rustls",
      },
      {
        name: "rcgen",
        version: "0.14.10",
        license: "MIT OR Apache-2.0",
        url: "https://github.com/rustls/rcgen",
      },
      {
        name: "x509-parser",
        version: "0.18.1",
        license: "MIT OR Apache-2.0",
        url: "https://github.com/rusticata/x509-parser",
      },
      {
        name: "mdns-sd",
        version: "0.22.0",
        license: "Apache-2.0 OR MIT",
        url: "https://github.com/keepsimple1/mdns-sd",
      },
      {
        name: "heifer",
        version: "0.9.1",
        license: "MIT OR Apache-2.0",
        url: "https://github.com/harpelm/Heifer",
      },
      {
        name: "image",
        version: "0.25.10",
        license: "MIT OR Apache-2.0",
        url: "https://github.com/image-rs/image",
      },
      { name: "zip", version: "9.9.0", license: "MIT", url: "https://github.com/zip-rs/zip2" },
      {
        name: "serde / serde_json",
        version: "1.0.229 / 1.0.154",
        license: "MIT OR Apache-2.0",
        url: "https://github.com/serde-rs/serde",
      },
      {
        name: "sha2",
        version: "0.11.1",
        license: "MIT OR Apache-2.0",
        url: "https://github.com/RustCrypto/hashes",
      },
      {
        name: "chrono",
        version: "0.4.45",
        license: "MIT OR Apache-2.0",
        url: "https://github.com/chronotope/chrono",
      },
      {
        name: "zeroize",
        version: "1.9.2",
        license: "Apache-2.0 OR MIT",
        url: "https://github.com/RustCrypto/utils",
      },
      {
        name: "windows-sys",
        version: "0.61.2",
        license: "MIT OR Apache-2.0",
        url: "https://github.com/microsoft/windows-rs",
      },
    ],
  },
];
