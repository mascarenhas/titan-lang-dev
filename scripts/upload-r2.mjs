#!/usr/bin/env node
/**
 * Publishes and verifies versioned playground asset folders on R2.
 *
 * A version is the directory staged by `scripts/build-playground-assets.mjs`:
 *
 *   <dir>/playground-assets.json          manifest (byte-identical to the versioned copy)
 *   <dir>/<version>/<path>                one file per manifest asset row
 *
 * and is served from `https://cdn.titan-lang.dev/playground/<version>/`.
 *
 * Publish (S3 API, needs R2 credentials):
 *   node scripts/upload-r2.mjs --dir <staged-dir> [--dry-run]
 *
 *   Validates the staged manifest and every payload (size caps, exact wireBytes,
 *   gzip decompression to exact decoded bytes), then uploads assets first and
 *   `<version>/playground-assets.json` last so a version URL is never
 *   half-published. Objects are create-only (`If-None-Match: *`): an existing
 *   object with matching size, Content-Type, and immutable Cache-Control is
 *   skipped; anything else fails without overwriting.
 *   Environment: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, and
 *   R2_ACCOUNT_ID (or CLOUDFLARE_ACCOUNT_ID, or an explicit R2_ENDPOINT).
 *
 * Verify (public HTTPS, no credentials):
 *   node scripts/upload-r2.mjs --verify-live --version <id> --titan-revision <commit>
 *                              [--base <url>] [--download <dir>]
 *
 *   Fetches `<base><version>/playground-assets.json` (exit 3 if HTTP 404),
 *   verifies `version` and `titanRevision`, and checks every asset for HTTP 200,
 *   exact wireBytes, valid gzip decoding to exact bytes, MIME type, immutable
 *   Cache-Control, `Access-Control-Allow-Origin: *`, and
 *   `Cross-Origin-Resource-Policy: cross-origin`. `--download` stages the
 *   verified version in the same layout as `build-playground-assets.mjs`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import zlib from "node:zlib";

const VERSION_RE = /^[A-Za-z0-9._-]+$/;
function isValidVersionId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value !== "." &&
    value !== ".." &&
    VERSION_RE.test(value)
  );
}

const MANIFEST_NAME = "playground-assets.json";
const KEY_PREFIX = "playground/";
const DEFAULT_BASE = "https://cdn.titan-lang.dev/playground/";
const IMMUTABLE = "public, max-age=31536000, immutable";
const MANIFEST_MIME = "application/json";
const GZIP_MIME = "application/gzip";
const MAX_WIRE_BYTES = 25 * 1024 * 1024;
const MAX_DECODED_BYTES = 128 * 1024 * 1024;
const CONCURRENCY = 4;
const R2_MAX_ATTEMPTS = 5;
const R2_RETRY_BASE_MS = Math.max(0, Number(process.env.R2_RETRY_BASE_MS ?? 500) || 0);
const EXIT_NOT_PUBLISHED = 3;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ALLOWED_CUI_REPO = "mascarenhas/titan-cui";
const ALLOWED_GPU_REPO = "mascarenhas/titan-gpu";
// Verification sends a cross-origin request so the CORS and CORP policies are exercised.
const VERIFY_ORIGIN = "https://titan-lang.dev";
class NotPublished extends Error {}
function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function fail(message) {
  throw new Error(message);
}

const physicalPath = (row) => (row.encoding === "gzip" ? `${row.path}.gz` : row.path);
const physicalMime = (row) => (row.encoding === "gzip" ? GZIP_MIME : row.mime);

function parseManifest(bytes, source) {
  if (bytes.length >= MAX_WIRE_BYTES) fail(`${source}: manifest exceeds ${MAX_WIRE_BYTES} bytes`);
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    fail(`${source}: invalid JSON (${error.message})`);
  }
  const bad = (why) => fail(`${source}: ${why}`);
  if (manifest?.schema !== 3) bad("schema must be 3");
  if (manifest.profile !== "validation") bad("profile must be 'validation'");
  if (typeof manifest.titanRevision !== "string" || !manifest.titanRevision) bad("missing titanRevision");
  if (!isValidVersionId(manifest.version)) bad("invalid playground manifest version");
  if (!Array.isArray(manifest.assets) || manifest.assets.length === 0) bad("assets must be a non-empty array");
  const physicalKeys = new Set([MANIFEST_NAME]);
  const byPath = new Map();
  let previous = null;
  for (const row of manifest.assets) {
    const { path: p, tier, bytes: size, mime, encoding, wireBytes } = row ?? {};
    if (typeof p !== "string" || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(p)) bad(`invalid asset path ${JSON.stringify(p)}`);
    if (p.split("/").some((segment) => segment === "." || segment === "..")) bad(`invalid asset path ${p}`);
    if (p.endsWith(".gz")) bad(`${p}: logical asset path must not end in .gz`);
    if (p === MANIFEST_NAME) bad(`asset path ${p} collides with the manifest`);
    if (previous !== null && !(previous < p)) bad(`asset rows are not sorted and unique at ${p}`);
    if (tier !== 1 && tier !== 2) bad(`${p}: tier must be 1 or 2`);
    if (encoding !== "identity" && encoding !== "gzip") bad(`${p}: encoding must be 'identity' or 'gzip'`);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_DECODED_BYTES) bad(`${p}: bytes must be in 0..${MAX_DECODED_BYTES}`);
    if (!Number.isSafeInteger(wireBytes) || wireBytes < 0 || wireBytes >= MAX_WIRE_BYTES) {
      bad(`${p}: wireBytes must be in 0..${MAX_WIRE_BYTES - 1}`);
    }
    if (typeof mime !== "string" || !mime) bad(`${p}: missing mime`);
    if (encoding === "identity" && wireBytes !== size) {
      bad(`${p}: identity row wireBytes must equal bytes`);
    }
    const physical = physicalPath(row);
    if (physicalKeys.has(physical)) bad(`physical key collision at ${physical}`);
    physicalKeys.add(physical);
    byPath.set(p, row);
    previous = p;
  }
  for (const field of ["sdkArchiveSha256", "sdkAbsentSha256", "sdkTargetAbiKey", "sdkSqliteSha256", "sdkStorageWorkerSha256"]) {
    if (manifest[field] !== undefined && (typeof manifest[field] !== "string" || !HEX64.test(manifest[field]))) {
      bad(`${field} must be a 64-hex lowercase SHA-256`);
    }
  }
  if (manifest.sdkStorageWorkerSha256 !== undefined) {
    const relayRow = byPath.get("titan-storage-relay-worker.mjs");
    if (!relayRow || relayRow.tier !== 2 || relayRow.encoding !== "identity") {
      bad("manifest with sdkStorageWorkerSha256 must declare tier-2 identity titan-storage-relay-worker.mjs");
    }
  }
  if (byPath.has("providers/gpu/gpu-capture.bindings.mjs")) {
    bad("forbidden asset providers/gpu/gpu-capture.bindings.mjs must not be shipped");
  }
  if (manifest.providers !== undefined) {
    if (!manifest.providers || typeof manifest.providers !== "object" || Array.isArray(manifest.providers)) {
      bad("providers must be an object");
    }
    for (const [id, desc] of Object.entries(manifest.providers)) {
      if (id !== "cui" && id !== "gpu") bad(`unsupported provider ${JSON.stringify(id)}`);
      if (!desc || typeof desc !== "object" || Array.isArray(desc)) bad(`provider ${id} must be an object`);
      const expectedRepo = id === "cui" ? ALLOWED_CUI_REPO : ALLOWED_GPU_REPO;
      const expectedArchive = `${id}.a`;
      if (desc.id !== id || desc.repo !== expectedRepo || desc.archiveName !== expectedArchive) {
        bad(`provider ${id} has invalid identity or repo`);
      }
      if (typeof desc.revision !== "string" || !HEX40.test(desc.revision)) {
        bad(`provider ${id} revision must be a 40-hex lowercase commit SHA`);
      }
      if (typeof desc.archiveSha256 !== "string" || !HEX64.test(desc.archiveSha256) ||
          typeof desc.catalogSha256 !== "string" || !HEX64.test(desc.catalogSha256)) {
        bad(`provider ${id} digests must be 64-hex lowercase SHA-256`);
      }
      if (typeof manifest.sdkArchiveSha256 !== "string" || !HEX64.test(manifest.sdkArchiveSha256)) {
        bad(`manifest with providers.${id} must declare sdkArchiveSha256`);
      }
      if (typeof manifest.sdkTargetAbiKey !== "string" || !HEX64.test(manifest.sdkTargetAbiKey)) {
        bad(`manifest with providers.${id} must declare sdkTargetAbiKey`);
      }
      if (!desc.bindings || typeof desc.bindings !== "object" || Array.isArray(desc.bindings)) {
        bad(`provider ${id} bindings map is missing`);
      }
      const expected = id === "cui"
        ? [
          [desc.lockPath, 1, "identity", "providers/cui/cui.lock.json"],
          [desc.catalogPath, 1, "gzip", "providers/cui/cui_catalog.bin"],
          [desc.archivePath, 2, "gzip", "providers/cui/cui.a"],
          [desc.bindings.base, 2, "identity", "providers/cui/cui.bindings.mjs"],
          [desc.bindings.panel, 2, "identity", "providers/cui/cui-panel.bindings.mjs"],
          [desc.bindings.webgl, 2, "identity", "providers/cui/cui-webgl.bindings.mjs"],
          [desc.bindings.hud, 2, "identity", "providers/cui/cui-hud.bindings.mjs"],
          [desc.noticesPath, 2, "identity", "licenses/cui-NOTICES.txt"],
        ]
        : [
          [desc.lockPath, 1, "identity", "providers/gpu/gpu.lock.json"],
          [desc.catalogPath, 1, "gzip", "providers/gpu/gpu_catalog.bin"],
          [desc.archivePath, 2, "gzip", "providers/gpu/gpu.a"],
          [desc.bindings.webgl, 2, "identity", "providers/gpu/gpu-webgl.bindings.mjs"],
          [desc.noticesPath, 2, "identity", "licenses/gpu-NOTICES.txt"],
        ];
      const allowedBindingKeys = id === "cui" ? new Set(["base", "panel", "webgl", "hud"]) : new Set(["webgl"]);
      for (const key of Object.keys(desc.bindings)) {
        if (!allowedBindingKeys.has(key)) bad(`provider ${id} declares unexpected binding key ${JSON.stringify(key)}`);
      }
      for (const [assetPath, tier, encoding, expectedPath] of expected) {
        if (assetPath !== expectedPath) bad(`provider ${id} path ${String(assetPath)} != ${expectedPath}`);
        const row = byPath.get(expectedPath);
        if (!row) bad(`provider ${id} asset ${expectedPath} is missing from assets`);
        if (row.tier !== tier || row.encoding !== encoding) {
          bad(`provider ${id} asset ${expectedPath} must have tier ${tier} and encoding ${encoding}`);
        }
      }
    }
  }
  return manifest;
}

function expectedTopLevelDigests(manifest) {
  const map = new Map();
  if (manifest.sdkArchiveSha256) map.set("titan.a", manifest.sdkArchiveSha256);
  if (manifest.sdkAbsentSha256) map.set("absent-modules", manifest.sdkAbsentSha256);
  if (manifest.sdkSqliteSha256) map.set("titan-sqlite3-service.wasm", manifest.sdkSqliteSha256);
  if (manifest.sdkStorageWorkerSha256) map.set("titan-storage-relay-worker.mjs", manifest.sdkStorageWorkerSha256);
  for (const id of ["cui", "gpu"]) {
    const desc = manifest.providers?.[id];
    if (desc) {
      map.set(desc.archivePath, desc.archiveSha256);
      map.set(desc.catalogPath, desc.catalogSha256);
    }
  }
  return map;
}

/** Validates a distributed provider `<id>.lock.json` wrapper & lock field bindings against manifest (`P4C-6`, `B6.4`). */
function validateProviderLockPayload(id, bytes, manifest, where) {
  const desc = manifest.providers?.[id];
  if (!desc) return;
  const lockFile = `${id}.lock.json`;
  const byPath = new Map(manifest.assets.map((row) => [row.path, row]));
  const archiveRow = byPath.get(desc.archivePath);
  const catalogRow = byPath.get(desc.catalogPath);
  let wrapper;
  try {
    wrapper = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    fail(`${where}: invalid JSON in ${lockFile} (${error.message})`);
  }
  if (!wrapper || typeof wrapper !== "object" || Array.isArray(wrapper) ||
      !wrapper.lock || typeof wrapper.lock !== "object" || Array.isArray(wrapper.lock) ||
      !wrapper.archive || typeof wrapper.archive !== "object" || Array.isArray(wrapper.archive) ||
      !wrapper.catalog || typeof wrapper.catalog !== "object" || Array.isArray(wrapper.catalog)) {
    fail(`${where}: ${lockFile} must contain non-optional lock, archive, and catalog objects`);
  }
  if (wrapper.archive.path !== `${id}.a.gz` || wrapper.archive.encoding !== "gzip" ||
      !archiveRow || wrapper.archive.bytes !== archiveRow.bytes) {
    fail(`${where}: ${lockFile} archive metadata does not match manifest ${desc.archivePath}`);
  }
  if (wrapper.catalog.path !== `${id}_catalog.bin` || !catalogRow || wrapper.catalog.bytes !== catalogRow.bytes) {
    fail(`${where}: ${lockFile} catalog metadata does not match manifest ${desc.catalogPath}`);
  }
  const { lock } = wrapper;
  if (lock.format !== "2" || lock.name !== desc.archiveName ||
      typeof lock.abi_key !== "string" || !HEX64.test(lock.abi_key) ||
      typeof lock.members_sha256 !== "string" || !HEX64.test(lock.members_sha256) ||
      typeof lock.sdk_sha256 !== "string" || !HEX64.test(lock.sdk_sha256)) {
    fail(`${where}: ${lockFile} lock identity fields are missing or invalid`);
  }
  if (manifest.sdkArchiveSha256 && lock.sdk_sha256 !== manifest.sdkArchiveSha256) {
    fail(`${where}: ${lockFile} sdk_sha256 (${lock.sdk_sha256}) != manifest (${manifest.sdkArchiveSha256})`);
  }
  if (manifest.sdkTargetAbiKey && lock.abi_key !== manifest.sdkTargetAbiKey) {
    fail(`${where}: ${lockFile} abi_key (${lock.abi_key}) != manifest (${manifest.sdkTargetAbiKey})`);
  }
  if (lock.archive_sha256 !== desc.archiveSha256) {
    fail(`${where}: ${lockFile} archive_sha256 (${String(lock.archive_sha256)}) != manifest (${desc.archiveSha256})`);
  }
  if (lock.catalog_sha256 !== desc.catalogSha256) {
    fail(`${where}: ${lockFile} catalog_sha256 (${String(lock.catalog_sha256)}) != manifest (${desc.catalogSha256})`);
  }
}

function checkPayload(row, bytes, where, expectedDigest = null, manifest = null) {
  if (bytes.length >= MAX_WIRE_BYTES) fail(`${where}: ${bytes.length} bytes reaches/exceeds ${MAX_WIRE_BYTES} byte limit`);
  if (bytes.length !== row.wireBytes) fail(`${where}: ${bytes.length} bytes, manifest says ${row.wireBytes}`);
  let decoded = bytes;
  if (row.encoding === "gzip") {
    try {
      decoded = zlib.gunzipSync(bytes, { maxOutputLength: Math.max(row.bytes, 1) });
    } catch (error) {
      fail(`${where}: invalid or oversized gzip payload (${error.message})`);
    }
    if (decoded.length !== row.bytes) fail(`${where}: decoded ${decoded.length} bytes, manifest says ${row.bytes}`);
  }
  if (expectedDigest !== null) {
    const actual = sha256(decoded);
    if (actual !== expectedDigest) {
      fail(`${where}: decoded SHA-256 ${actual} does not match manifest ${expectedDigest}`);
    }
  }
  for (const id of ["cui", "gpu"]) {
    if (manifest?.providers?.[id] && row.path === manifest.providers[id].lockPath) {
      validateProviderLockPayload(id, decoded, manifest, where);
    }
  }
}

async function eachLimited(items, worker) {
  let next = 0;
  const run = async () => {
    while (next < items.length) await worker(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, run));
}

function formatBytes(n) {
  return n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MiB` : `${n} B`;
}

// ---------------------------------------------------------------------------
// Minimal S3 client (AWS Signature Version 4, region "auto") for the R2 API.

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function encodeKey(key) {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join("/");
}

function r2Client({ endpoint, bucket, accessKeyId, secretAccessKey }) {
  const base = new URL(endpoint);
  const host = base.host;
  const region = "auto";

  async function request(method, key, { body, headers = {} } = {}) {
    const uri = `/${bucket}/${encodeKey(key)}`;
    const payloadHash = sha256(body ?? Buffer.alloc(0));
    const retryableStatus = (status) => status === 408 || status === 429 || (status >= 500 && status < 600);
    for (let attempt = 1; ; attempt++) {
      const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
      const date = amzDate.slice(0, 8);
      const all = { ...headers, host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
      const names = Object.keys(all).map((name) => name.toLowerCase()).sort();
      const lower = Object.fromEntries(Object.entries(all).map(([name, value]) => [name.toLowerCase(), String(value).trim()]));
      const signedHeaders = names.join(";");
      // Each canonical header line ends in "\n", so the join leaves the blank line SigV4 requires.
      const canonicalHeaders = names.map((name) => `${name}:${lower[name]}\n`).join("");
      const canonical = [method, uri, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
      const scope = `${date}/${region}/s3/aws4_request`;
      const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(Buffer.from(canonical))].join("\n");
      let key4 = hmac(`AWS4${secretAccessKey}`, date);
      for (const part of [region, "s3", "aws4_request"]) key4 = hmac(key4, part);
      const signature = crypto.createHmac("sha256", key4).update(toSign).digest("hex");
      // fetch derives Host from the URL; it was signed above and must not be sent twice.
      const { host: _host, ...sent } = lower;
      sent.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
      let response;
      let err;
      try {
        response = await fetch(`${base.origin}${uri}`, { method, headers: sent, body });
        if (!retryableStatus(response.status) || attempt >= R2_MAX_ATTEMPTS) return response;
        await response.body?.cancel().catch(() => {});
      } catch (caught) {
        if (attempt >= R2_MAX_ATTEMPTS) throw caught;
        err = caught;
      }
      const delayMs = R2_RETRY_BASE_MS * (1 << (attempt - 1));
      console.warn(
        `[upload-r2] retry ${attempt}/${R2_MAX_ATTEMPTS - 1} ${method} ${key}: ` +
          `${err ? err.message : `HTTP ${response.status}`} (waiting ${delayMs} ms)`,
      );
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  return {
    async head(key) {
      // R2 omits Content-Length from HEAD replies it would compress; fetch asks for gzip by default.
      const response = await request("HEAD", key, { headers: { "accept-encoding": "identity" } });
      if (response.status === 404) return null;
      if (!response.ok) fail(`HEAD ${key}: HTTP ${response.status}`);
      return {
        bytes: Number(response.headers.get("content-length")),
        mime: response.headers.get("content-type"),
        cacheControl: response.headers.get("cache-control"),
      };
    },
    // Create-only: returns false, writing nothing, when the key already exists.
    async create(key, bytes, { mime }) {
      const response = await request("PUT", key, {
        body: bytes,
        headers: { "cache-control": IMMUTABLE, "content-type": mime, "if-none-match": "*" },
      });
      if (response.status === 412) return false;
      if (!response.ok) fail(`PUT ${key}: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
      return true;
    },
  };
}

function credentialsFromEnv() {
  const env = process.env;
  const accountId = env.R2_ACCOUNT_ID || env.CLOUDFLARE_ACCOUNT_ID;
  const values = {
    // R2_ENDPOINT selects a jurisdiction endpoint (e.g. <account>.eu.r2.cloudflarestorage.com).
    endpoint: env.R2_ENDPOINT || (accountId && `https://${accountId}.r2.cloudflarestorage.com`),
    bucket: env.R2_BUCKET,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  };
  const names = { endpoint: "R2_ACCOUNT_ID", bucket: "R2_BUCKET", accessKeyId: "R2_ACCESS_KEY_ID", secretAccessKey: "R2_SECRET_ACCESS_KEY" };
  const missing = Object.keys(values).filter((name) => !values[name]).map((name) => names[name]);
  return { values, missing };
}

// ---------------------------------------------------------------------------

async function publish({ dir, dryRun }) {
  const manifestPath = path.join(dir, MANIFEST_NAME);
  const manifestBytes = fs.readFileSync(manifestPath);
  const manifest = parseManifest(manifestBytes, manifestPath);
  const versionDir = path.join(dir, manifest.version);
  const versioned = path.join(versionDir, MANIFEST_NAME);
  if (fs.existsSync(versioned) && !fs.readFileSync(versioned).equals(manifestBytes)) {
    fail(`${versioned} differs from ${manifestPath}`);
  }

  // Every staged row is checked before anything is uploaded.
  const expectedDigests = expectedTopLevelDigests(manifest);
  const rows = manifest.assets.map((row) => {
    const physical = physicalPath(row);
    const file = path.join(versionDir, ...physical.split("/"));
    checkPayload(row, fs.readFileSync(file), file, expectedDigests.get(row.path) ?? null, manifest);
    return { ...row, file, key: `${KEY_PREFIX}${manifest.version}/${physical}`, uploadMime: physicalMime(row) };
  });
  const totalWire = rows.reduce((sum, row) => sum + row.wireBytes, 0);
  const totalRaw = rows.reduce((sum, row) => sum + row.bytes, 0);
  console.log(
    `[upload-r2] version ${manifest.version}: ${rows.length} assets, ${formatBytes(totalWire)} wire / ${formatBytes(totalRaw)} raw (titan ${manifest.titanRevision})`,
  );

  const { values, missing } = credentialsFromEnv();
  if (missing.length && !dryRun) fail(`missing environment: ${missing.join(", ")}`);
  const client = missing.length ? null : r2Client(values);
  if (client) console.log(`[upload-r2] bucket ${values.bucket}`);
  else console.log("[upload-r2] no R2 credentials; dry run cannot check existing objects");

  const manifestRow = {
    key: `${KEY_PREFIX}${manifest.version}/${MANIFEST_NAME}`,
    file: manifestPath,
    encoding: "identity",
    bytes: manifestBytes.length,
    wireBytes: manifestBytes.length,
    mime: MANIFEST_MIME,
    uploadMime: MANIFEST_MIME,
  };
  // Keys are immutable: an existing object must match this row's metadata, or publishing stops.
  const existing = async (row) => {
    const found = await client.head(row.key);
    if (found === null) return false;
    if (found.bytes === row.wireBytes && found.mime === row.uploadMime && found.cacheControl === IMMUTABLE) {
      return true;
    }
    fail(
      `${row.key} already exists with different metadata (${found.bytes} B, ${found.mime}, ${found.cacheControl}); ` +
        "published objects are immutable and never overwritten",
    );
  };

  let uploaded = 0;
  let skipped = 0;
  const upload = async (row, read) => {
    if (client && (await existing(row))) {
      skipped++;
      console.log(`  present  ${row.key}`);
      return;
    }
    if (dryRun) {
      uploaded++;
      console.log(`  would put ${row.key} (${formatBytes(row.wireBytes)}, ${row.uploadMime})`);
      return;
    }
    const body = read();
    checkPayload(row, body, row.file);
    if (!(await client.create(row.key, body, { mime: row.uploadMime }))) {
      if (!(await existing(row))) fail(`${row.key}: create-only PUT was refused, but the object is absent`);
      skipped++;
      console.log(`  present  ${row.key} (created concurrently)`);
      return;
    }
    uploaded++;
    console.log(`  put      ${row.key} (${formatBytes(row.wireBytes)}, ${row.uploadMime})`);
  };

  await eachLimited(rows, (row) => upload(row, () => fs.readFileSync(row.file)));
  // The manifest goes last: its presence marks the version complete.
  await upload(manifestRow, () => manifestBytes);
  console.log(`[upload-r2] ${dryRun ? "dry run: " : ""}${uploaded} ${dryRun ? "to upload" : "uploaded"}, ${skipped} already present`);
}

function normalizeBase(base) {
  const url = new URL(base);
  if (url.protocol !== "https:" && url.protocol !== "http:") fail(`--base must be an HTTP(S) URL: ${base}`);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url.href;
}

function checkCdnHeaders(response, mime, expectedBytes) {
  const problems = [];
  const header = (name) => response.headers.get(name);
  if (header("content-type") !== mime) problems.push(`Content-Type ${header("content-type")}, expected ${mime}`);
  if (header("cache-control")?.replace(/\s+/g, "") !== IMMUTABLE.replace(/\s+/g, "")) problems.push(`Cache-Control ${header("cache-control")}`);
  if (header("access-control-allow-origin") !== "*") problems.push(`Access-Control-Allow-Origin ${header("access-control-allow-origin")}`);
  if (header("cross-origin-resource-policy") !== "cross-origin") {
    problems.push(`Cross-Origin-Resource-Policy ${header("cross-origin-resource-policy")}`);
  }
  const contentEncoding = header("content-encoding");
  if (mime === GZIP_MIME && contentEncoding) {
    problems.push(`Content-Encoding ${contentEncoding} must be absent for ${GZIP_MIME}`);
  }
  const cl = header("content-length");
  if (cl !== null && /^\d+$/.test(cl.trim())) {
    const declared = Number(cl.trim());
    if (declared >= MAX_WIRE_BYTES || (expectedBytes !== null && !contentEncoding && declared !== expectedBytes)) {
      problems.push(`Content-Length ${declared}, expected ${expectedBytes ?? `< ${MAX_WIRE_BYTES}`}`);
    }
  }
  return problems;
}

async function readStreamBoundedMax(response, url, maxExclusiveBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.byteLength >= maxExclusiveBytes) {
      await reader.cancel();
      fail(`${url}: response exceeds ${maxExclusiveBytes} bytes`);
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    loaded += value.byteLength;
  }
  return Buffer.concat(chunks, loaded);
}

async function readStreamExact(response, url, expectedBytes) {
  if (!response.body) {
    if (expectedBytes !== 0) fail(`${url}: empty response body, expected ${expectedBytes} bytes`);
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const bytes = Buffer.allocUnsafe(expectedBytes);
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.byteLength > expectedBytes) {
      await reader.cancel();
      fail(`${url}: response exceeds expected ${expectedBytes} bytes`);
    }
    bytes.set(value, loaded);
    loaded += value.byteLength;
  }
  if (loaded !== expectedBytes) fail(`${url}: ${loaded} bytes, expected ${expectedBytes}`);
  return bytes;
}

async function verifyLive({ version, titanRevision, cuiRevision, cuiRepo, gpuRevision, gpuRepo, base, download }) {
  if (!isValidVersionId(version)) fail(`invalid --version: ${version}`);
  if (!HEX40.test(titanRevision)) fail(`--titan-revision must be a full lowercase commit ID: ${titanRevision}`);
  if (cuiRevision !== undefined) {
    if (!HEX40.test(cuiRevision)) fail(`--cui-revision must be a full lowercase commit ID: ${cuiRevision}`);
    if (cuiRepo !== undefined && cuiRepo !== ALLOWED_CUI_REPO) {
      fail(`--cui-repo must be ${ALLOWED_CUI_REPO}: ${cuiRepo}`);
    }
  }
  if (gpuRevision !== undefined) {
    if (!HEX40.test(gpuRevision)) fail(`--gpu-revision must be a full lowercase commit ID: ${gpuRevision}`);
    if (gpuRepo !== undefined && gpuRepo !== ALLOWED_GPU_REPO) {
      fail(`--gpu-repo must be ${ALLOWED_GPU_REPO}: ${gpuRepo}`);
    }
  }
  const versionUrl = new URL(`${version}/`, normalizeBase(base)).href;
  const manifestUrl = `${versionUrl}${MANIFEST_NAME}`;
  console.log(`[upload-r2] checking ${manifestUrl}`);

  const manifestResp = await fetch(manifestUrl, { headers: { origin: VERIFY_ORIGIN }, cache: "no-store" });
  if (manifestResp.status === 404) {
    await manifestResp.body?.cancel().catch(() => {});
    throw new NotPublished(`version ${version} is not published: ${manifestUrl} returned HTTP 404`);
  }
  if (!manifestResp.ok) {
    await manifestResp.body?.cancel().catch(() => {});
    fail(`${manifestUrl}: HTTP ${manifestResp.status}`);
  }
  const manifestProblems = checkCdnHeaders(manifestResp, MANIFEST_MIME, null);
  if (manifestProblems.length) {
    await manifestResp.body?.cancel().catch(() => {});
    fail(`${manifestUrl}: ${manifestProblems.join("; ")}`);
  }
  const manifestBytes = await readStreamBoundedMax(manifestResp, manifestUrl, MAX_WIRE_BYTES);
  const manifest = parseManifest(manifestBytes, manifestUrl);
  if (manifest.version !== version) {
    fail(`${manifestUrl} declares version ${manifest.version}, expected ${version}`);
  }
  if (manifest.titanRevision !== titanRevision) {
    fail(`${manifestUrl} was built from Titan ${manifest.titanRevision}, but the pinned Titan revision is ${titanRevision}`);
  }
  if (cuiRevision !== undefined) {
    const cui = manifest.providers?.cui;
    const expectedRepo = cuiRepo ?? ALLOWED_CUI_REPO;
    if (!cui) fail(`${manifestUrl} has no providers.cui descriptor, but --cui-revision ${cuiRevision} is pinned`);
    if (cui.repo !== expectedRepo) {
      fail(`${manifestUrl} providers.cui repo is ${cui.repo}, expected ${expectedRepo}`);
    }
    if (cui.revision !== cuiRevision) {
      fail(`${manifestUrl} was built from titan-cui ${cui.revision}, but the pinned titan-cui revision is ${cuiRevision}`);
    }
    if (!manifest.sdkArchiveSha256 || !manifest.sdkAbsentSha256 || !manifest.sdkTargetAbiKey ||
        !manifest.sdkSqliteSha256 || !manifest.sdkStorageWorkerSha256) {
      fail(`${manifestUrl} is missing top-level SDK digests required for 0.7.0+ CUI/SQLite verification`);
    }
  }
  if (gpuRevision !== undefined) {
    const gpu = manifest.providers?.gpu;
    const expectedRepo = gpuRepo ?? ALLOWED_GPU_REPO;
    if (!gpu) fail(`${manifestUrl} has no providers.gpu descriptor, but --gpu-revision ${gpuRevision} is pinned`);
    if (gpu.repo !== expectedRepo) {
      fail(`${manifestUrl} providers.gpu repo is ${gpu.repo}, expected ${expectedRepo}`);
    }
    if (gpu.revision !== gpuRevision) {
      fail(`${manifestUrl} was built from titan-gpu ${gpu.revision}, but the pinned titan-gpu revision is ${gpuRevision}`);
    }
    if (!manifest.sdkArchiveSha256) {
      fail(`${manifestUrl} is missing top-level sdkArchiveSha256 required for GPU verification`);
    }
  }
  console.log(`[upload-r2] verifying ${versionUrl} (${manifest.assets.length} assets)`);

  const expectedDigests = expectedTopLevelDigests(manifest);
  const target = download ? path.join(download, version) : null;
  await eachLimited(manifest.assets, async (row) => {
    const physical = physicalPath(row);
    const url = `${versionUrl}${physical}`;
    const response = await fetch(url, { headers: { origin: VERIFY_ORIGIN }, cache: "no-store" });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      fail(`${url}: HTTP ${response.status}`);
    }
    const problems = checkCdnHeaders(response, physicalMime(row), row.wireBytes);
    if (problems.length) {
      await response.body?.cancel().catch(() => {});
      fail(`${url}: ${problems.join("; ")}`);
    }
    const bytes = await readStreamExact(response, url, row.wireBytes);
    checkPayload(row, bytes, url, expectedDigests.get(row.path) ?? null, manifest);
    if (target) {
      const file = path.join(target, ...physical.split("/"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
    }
    console.log(`  ok  ${physical} (${formatBytes(row.wireBytes)} wire / ${formatBytes(row.bytes)} raw)`);
  });
  if (target) {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, MANIFEST_NAME), manifestBytes);
    fs.writeFileSync(path.join(download, MANIFEST_NAME), manifestBytes);
    console.log(`[upload-r2] staged verified version in ${download}`);
  }
  console.log(`[upload-r2] version ${version} is live and complete`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      dir: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "verify-live": { type: "boolean", default: false },
      version: { type: "string" },
      "titan-revision": { type: "string" },
      "cui-revision": { type: "string" },
      "cui-repo": { type: "string" },
      "gpu-revision": { type: "string" },
      "gpu-repo": { type: "string" },
      base: { type: "string", default: DEFAULT_BASE },
      download: { type: "string" },
    },
    strict: true,
  });
  if (values["verify-live"]) {
    if (!values.version || !values["titan-revision"] || values.dir || values["dry-run"]) {
      fail("usage: --verify-live --version <id> --titan-revision <commit> [--cui-revision <commit>] [--cui-repo <owner/repo>] [--gpu-revision <commit>] [--gpu-repo <owner/repo>] [--base <url>] [--download <dir>]");
    }
    await verifyLive({
      version: values.version,
      titanRevision: values["titan-revision"],
      cuiRevision: values["cui-revision"],
      cuiRepo: values["cui-repo"],
      gpuRevision: values["gpu-revision"],
      gpuRepo: values["gpu-repo"],
      base: values.base,
      download: values.download,
    });
  } else {
    if (!values.dir || values.version || values["titan-revision"] || values["cui-revision"] || values["cui-repo"] ||
        values["gpu-revision"] || values["gpu-repo"] || values.download) {
      fail("usage: --dir <staged-dir> [--dry-run]");
    }
    await publish({ dir: values.dir, dryRun: values["dry-run"] });
  }
}

main().catch((error) => {
  // fetch() reports network failures as "fetch failed" with the reason in `cause`.
  const cause = error.cause?.message ? ` (${error.cause.message})` : "";
  console.error(`[upload-r2] ${error instanceof NotPublished ? "" : "error: "}${error.message}${cause}`);
  process.exit(error instanceof NotPublished ? EXIT_NOT_PUBLISHED : 1);
});
