#!/usr/bin/env node
// Mirror GitHub release assets to the same tag's CNB release.
// Used by .github/workflows/release.yml after the Windows build succeeds.
// Requires CNB_TOKEN (repo-release read/write) and CNB_REPO (group/repo).

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";

const API = "https://api.cnb.cool";
const ACCEPT = "application/vnd.cnb.api+json";

const token = process.env.CNB_TOKEN;
const repo = process.env.CNB_REPO;
const tag = process.env.RELEASE_TAG;
const assetDir = process.env.ASSET_DIR ?? "release-assets";
const checksumsFile = process.env.CHECKSUMS_FILE ?? "SHA256SUMS";
const releaseNotesFile = process.env.RELEASE_NOTES_FILE ?? "release-notes.md";

function fail(message) {
  console.error(`[mirror-cnb] ${message}`);
  process.exit(1);
}

if (!token) fail("CNB_TOKEN is not set");
if (!repo) fail("CNB_REPO is not set (expected group/repo)");
if (!tag) fail("RELEASE_TAG is not set");

const headers = {
  Accept: ACCEPT,
  Authorization: `Bearer ${token}`,
};

async function request(method, pathOrUrl, body, extraHeaders = {}) {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${API}${pathOrUrl}`;
  const response = await fetch(url, {
    method,
    headers: { ...headers, ...extraHeaders },
    ...(body === undefined
      ? {}
      : {
          body: JSON.stringify(body),
          headers: {
            ...headers,
            ...extraHeaders,
            "Content-Type": "application/json",
          },
        }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${method} ${url} -> ${response.status}: ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

function unwrap(data) {
  return data && typeof data === "object" && "data" in data ? data.data : data;
}

async function findRelease() {
  const path = `/${repo}/-/releases/tags/${encodeURIComponent(tag)}`;
  let lastError;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      const release = unwrap(await request("GET", path));
      if (release?.id) return release.id;
      lastError = new Error(`release ${tag} has no id`);
    } catch (error) {
      lastError = error;
    }
    console.log(`[mirror-cnb] waiting for CNB release ${tag} (attempt ${attempt}/6)`);
    await new Promise((r) => setTimeout(r, 20_000));
  }
  throw lastError ?? new Error(`release ${tag} not found`);
}

function parseChecksums(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (match) map.set(basename(match[2].trim()), match[1].toLowerCase());
  }
  return map;
}

async function main() {
  const checksumsPath = resolve(assetDir, checksumsFile);
  let checksums = new Map();
  try {
    checksums = parseChecksums(await readFile(checksumsPath, "utf8"));
  } catch {
    console.log(`[mirror-cnb] no ${checksumsFile} found, skipping hash verification`);
  }

  const { readdir } = await import("node:fs/promises");
  const files = (await readdir(assetDir))
    .filter((name) => name.endsWith(".exe") || name.endsWith(".zip") || name === checksumsFile)
    .sort();
  if (files.length === 0) fail(`no .exe or .zip assets found in ${assetDir}`);

  const verified = [];
  for (const name of files) {
    const filePath = resolve(assetDir, name);
    const expected = checksums.get(name);
    if (expected) {
      const actual = createHash("sha256")
        .update(await readFile(filePath))
        .digest("hex");
      if (actual !== expected) fail(`SHA256 mismatch for ${name}: ${actual} != ${expected}`);
    }
    verified.push({ name, filePath, size: (await stat(filePath)).size });
    console.log(`[mirror-cnb] ${expected ? "verified" : "queued"} ${name}`);
  }

  const releaseId = await findRelease();
  for (const asset of verified) {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const info = unwrap(
          await request("POST", `/${repo}/-/releases/${releaseId}/asset-upload-url`, {
            asset_name: asset.name,
            size: asset.size,
            overwrite: true,
            ttl: 0,
          }),
        );
        // upload_url is a presigned COS URL; send raw bytes, no Authorization header.
        const bytes = await readFile(asset.filePath);
        const putResponse = await fetch(info.upload_url, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: bytes,
        });
        if (!putResponse.ok) {
          throw new Error(`PUT ${asset.name} -> ${putResponse.status}`);
        }
        await request("POST", info.verify_url);
        console.log(`[mirror-cnb] uploaded ${asset.name} (${asset.size} bytes)`);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        console.log(`[mirror-cnb] upload ${asset.name} failed (attempt ${attempt}/3)`);
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
    if (lastError) throw lastError;
  }

  // Patch the release description from the changelog section produced by the workflow.
  // The CNB git:release task creates an empty release, so mirroring assets alone leaves
  // the release body blank. A missing notes file is not fatal (assets are the core output).
  try {
    const notes = (await readFile(resolve(releaseNotesFile), "utf8")).trim();
    if (notes) {
      await request("PATCH", `/${repo}/-/releases/${releaseId}`, { body: notes });
      console.log(`[mirror-cnb] patched release description from ${releaseNotesFile}`);
    } else {
      console.log(`[mirror-cnb] ${releaseNotesFile} is empty, skipping description patch`);
    }
  } catch (error) {
    console.log(`[mirror-cnb] could not patch release description: ${error.message}`);
  }

  console.log(`[mirror-cnb] done: ${verified.length} asset(s) mirrored to ${tag}`);
}

main().catch((error) => fail(error.message));
