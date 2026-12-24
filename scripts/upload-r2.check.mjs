#!/usr/bin/env node
// No-network check for scripts/upload-r2.mjs: drives the real CLI against an in-process
// fake S3 bucket (create-only PUT, HEAD metadata) and a static CDN over that bucket.
// Usage: node scripts/upload-r2.check.mjs
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import zlib from "node:zlib";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "upload-r2.mjs");
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const REV = "9649f852e9e21046fc574e5c11d81f68b6393e24";
const VERSION = "0.7.0-1";

const CUI_REV = "ae135c3c01f864eef05028fee7c66e180b5f367d";
const GPU_REV = "4046def39d2912b2dbd0df4c27d013950b26cf95";

const ABI_KEY = "c".repeat(64);
function stage(dir, {
  pretty = true, schema = 3, version = VERSION, extraRow = null,
  withCui = false, badCuiDigest = false, badCuiLock = false,
  withGpu = false, badGpuDigest = false, badGpuLock = false, includeGpuCapture = false,
} = {}) {
  const files = {
    "a.wasm": [Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]), "application/wasm", 1, "gzip"],
    "b.mjs": [Buffer.from("export default 1;\n"), "text/javascript", 1, "identity"],
    "vendor/c.json": [Buffer.from('{"ok":true}\n'), "application/json", 2, "identity"],
  };
  let extraMeta = {};
  if (withCui) {
    const titanArchive = Buffer.from("!<arch>\n");
    const sqliteWasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 2]);
    const workerJs = Buffer.from("// storage worker\n");
    const relayWorkerJs = Buffer.from("// storage relay worker\n");
    const cuiArchive = Buffer.from("!<arch>\ncui");
    const cuiCatalog = Buffer.from("TITAN-CAT");
    const cuiArchiveSha = badCuiDigest ? "0".repeat(64) : sha(cuiArchive);
    const cuiCatalogSha = sha(cuiCatalog);
    const lockBody = badCuiLock
      ? Buffer.from('{"archive":{"path":"cui.a.gz","encoding":"gzip","bytes":11},"catalog":{"path":"cui_catalog.bin","bytes":9},"lock":{}}\n')
      : Buffer.from(`${JSON.stringify({
        archive: { path: "cui.a.gz", encoding: "gzip", bytes: cuiArchive.length },
        catalog: { path: "cui_catalog.bin", bytes: cuiCatalog.length },
        lock: {
          abi_key: ABI_KEY,
          archive_sha256: cuiArchiveSha,
          catalog_sha256: cuiCatalogSha,
          format: "2",
          members_sha256: "a".repeat(64),
          name: "cui.a",
          sdk_sha256: sha(titanArchive),
        },
      })}\n`);
    const absentModules = Buffer.from("foo\n");
    files["titan.a"] = [titanArchive, "application/octet-stream", 2, "gzip"];
    files["absent-modules"] = [absentModules, "application/octet-stream", 1, "identity"];
    files["titan-sqlite3-service.wasm"] = [sqliteWasm, "application/wasm", 2, "gzip"];
    files["titan-storage-worker.mjs"] = [workerJs, "text/javascript", 2, "identity"];
    files["titan-storage-relay-worker.mjs"] = [relayWorkerJs, "text/javascript", 2, "identity"];
    files["providers/cui/cui.lock.json"] = [lockBody, "application/json", 1, "identity"];
    files["providers/cui/cui_catalog.bin"] = [cuiCatalog, "application/octet-stream", 1, "gzip"];
    files["providers/cui/cui.a"] = [cuiArchive, "application/octet-stream", 2, "gzip"];
    files["providers/cui/cui.bindings.mjs"] = [Buffer.from("export {};\n"), "text/javascript", 2, "identity"];
    files["providers/cui/cui-panel.bindings.mjs"] = [Buffer.from("export {};\n"), "text/javascript", 2, "identity"];
    files["providers/cui/cui-webgl.bindings.mjs"] = [Buffer.from("export {};\n"), "text/javascript", 2, "identity"];
    files["providers/cui/cui-hud.bindings.mjs"] = [Buffer.from("export {};\n"), "text/javascript", 2, "identity"];
    files["licenses/cui-NOTICES.txt"] = [Buffer.from("MIT\n"), "text/plain; charset=utf-8", 2, "identity"];
    extraMeta = {
      sdkArchiveSha256: sha(titanArchive),
      sdkAbsentSha256: sha(absentModules),
      sdkTargetAbiKey: ABI_KEY,
      sdkSqliteSha256: sha(sqliteWasm),
      sdkStorageWorkerSha256: sha(relayWorkerJs),
      providers: {
        cui: {
          id: "cui",
          repo: "mascarenhas/titan-cui",
          revision: CUI_REV,
          version: "0.1.0",
          archiveName: "cui.a",
          lockPath: "providers/cui/cui.lock.json",
          catalogPath: "providers/cui/cui_catalog.bin",
          archivePath: "providers/cui/cui.a",
          archiveSha256: badCuiDigest ? "0".repeat(64) : sha(cuiArchive),
          catalogSha256: sha(cuiCatalog),
          bindings: {
            base: "providers/cui/cui.bindings.mjs",
            panel: "providers/cui/cui-panel.bindings.mjs",
            webgl: "providers/cui/cui-webgl.bindings.mjs",
            hud: "providers/cui/cui-hud.bindings.mjs",
          },
          noticesPath: "licenses/cui-NOTICES.txt",
        },
      },
    };
  }
  if (withGpu) {
    const titanArchive = files["titan.a"]?.[0] ?? Buffer.from("!<arch>\n");
    if (!files["titan.a"]) {
      files["titan.a"] = [titanArchive, "application/octet-stream", 2, "gzip"];
      extraMeta.sdkArchiveSha256 = sha(titanArchive);
      extraMeta.sdkTargetAbiKey = ABI_KEY;
    }
    const gpuArchive = Buffer.from("!<arch>\ngpu");
    const gpuCatalog = Buffer.from("TITAN-GPU-CAT");
    const gpuArchiveSha = badGpuDigest ? "0".repeat(64) : sha(gpuArchive);
    const gpuCatalogSha = sha(gpuCatalog);
    const gpuLockBody = badGpuLock
      ? Buffer.from('{"archive":{"path":"gpu.a.gz","encoding":"gzip","bytes":11},"catalog":{"path":"gpu_catalog.bin","bytes":13},"lock":{}}\n')
      : Buffer.from(`${JSON.stringify({
        archive: { path: "gpu.a.gz", encoding: "gzip", bytes: gpuArchive.length },
        catalog: { path: "gpu_catalog.bin", bytes: gpuCatalog.length },
        lock: {
          abi_key: ABI_KEY,
          archive_sha256: gpuArchiveSha,
          catalog_sha256: gpuCatalogSha,
          format: "2",
          members_sha256: "b".repeat(64),
          name: "gpu.a",
          sdk_sha256: sha(titanArchive),
        },
      })}\n`);
    files["providers/gpu/gpu.lock.json"] = [gpuLockBody, "application/json", 1, "identity"];
    files["providers/gpu/gpu_catalog.bin"] = [gpuCatalog, "application/octet-stream", 1, "gzip"];
    files["providers/gpu/gpu.a"] = [gpuArchive, "application/octet-stream", 2, "gzip"];
    files["providers/gpu/gpu-webgl.bindings.mjs"] = [Buffer.from("export {};\n"), "text/javascript", 2, "identity"];
    if (includeGpuCapture) {
      files["providers/gpu/gpu-capture.bindings.mjs"] = [Buffer.from("export {};\n"), "text/javascript", 2, "identity"];
    }
    files["licenses/gpu-NOTICES.txt"] = [Buffer.from("MIT\n"), "text/plain; charset=utf-8", 2, "identity"];
    extraMeta.providers = {
      ...(extraMeta.providers ?? {}),
      gpu: {
        id: "gpu",
        repo: "mascarenhas/titan-gpu",
        revision: GPU_REV,
        version: "0.1.0",
        archiveName: "gpu.a",
        lockPath: "providers/gpu/gpu.lock.json",
        catalogPath: "providers/gpu/gpu_catalog.bin",
        archivePath: "providers/gpu/gpu.a",
        archiveSha256: gpuArchiveSha,
        catalogSha256: gpuCatalogSha,
        bindings: {
          webgl: "providers/gpu/gpu-webgl.bindings.mjs",
        },
        noticesPath: "licenses/gpu-NOTICES.txt",
      },
    };
  }
  const wires = new Map();
  const assets = Object.keys(files).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map((p) => {
    const [raw, mime, tier, encoding] = files[p];
    const wire = encoding === "gzip" ? zlib.gzipSync(raw, { level: 9 }) : raw;
    wires.set(p, { wire, encoding });
    return { path: p, tier, bytes: raw.length, mime, encoding, wireBytes: wire.length };
  });
  if (extraRow) assets.push(extraRow);
  const body = { schema, version, titanRevision: REV, profile: "validation", ...extraMeta, assets };
  const manifest = Buffer.from(pretty ? `${JSON.stringify(body, null, 2)}\n` : JSON.stringify(body));
  fs.rmSync(dir, { recursive: true, force: true });
  for (const p of Object.keys(files)) {
    const { wire, encoding } = wires.get(p);
    const f = path.join(dir, version, encoding === "gzip" ? `${p}.gz` : p);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, wire);
  }
  fs.writeFileSync(path.join(dir, "playground-assets.json"), manifest);
  fs.writeFileSync(path.join(dir, version, "playground-assets.json"), manifest);
  return { version, manifest, assets };
}

// Fake bucket: key -> { body, headers }. Hooks let a test act between requests.
const bucket = new Map();
const hooks = { onHead: null, onPut: null };
const s3 = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const key = decodeURIComponent(req.url.replace(/^\/test-bucket\//, ""));
    assert.match(req.headers.authorization ?? "", /^AWS4-HMAC-SHA256 Credential=AKID\//);
    if (req.method === "HEAD") {
      const override = hooks.onHead?.(key, req, res);
      if (override === true) return;
      const obj = bucket.get(key);
      if (!obj) return res.writeHead(404).end();
      return res.writeHead(200, { "content-length": obj.body.length, ...obj.headers }).end();
    }
    if (req.method === "PUT") {
      const body = Buffer.concat(chunks);
      const override = hooks.onPut?.(key, body, req, res);
      if (override === true) return;
      assert.equal(req.headers["x-amz-content-sha256"], sha(body), "signed payload hash is the sent body");
      if (req.headers["if-none-match"] !== "*") return res.writeHead(400).end("not create-only");
      if (bucket.has(key)) return res.writeHead(412).end();
      bucket.set(key, {
        body,
        headers: {
          "content-type": req.headers["content-type"],
          "cache-control": req.headers["cache-control"],
        },
      });
      return res.writeHead(200).end();
    }
    res.writeHead(405).end();
  });
});

// Static CDN over the fake bucket (with optional custom route override for streaming faults).
let cdnExtraHeaders = () => ({ "cross-origin-resource-policy": "cross-origin" });
let cdnCustomHandler = null;
const cdn = http.createServer((req, res) => {
  if (cdnCustomHandler && cdnCustomHandler(req, res)) return;
  const obj = bucket.get(decodeURIComponent(req.url.slice(1)));
  if (!obj) return res.writeHead(404).end();
  res.writeHead(200, { ...obj.headers, "access-control-allow-origin": "*", ...cdnExtraHeaders(req.url) }).end(obj.body);
});
await new Promise((r) => s3.listen(0, "127.0.0.1", r));
await new Promise((r) => cdn.listen(0, "127.0.0.1", r));

const env = {
  ...process.env,
  R2_ENDPOINT: `http://127.0.0.1:${s3.address().port}`,
  R2_BUCKET: "test-bucket",
  R2_ACCESS_KEY_ID: "AKID",
  R2_SECRET_ACCESS_KEY: "secret",
  R2_RETRY_BASE_MS: "1",
};
const cdnBase = `http://127.0.0.1:${cdn.address().port}/playground/`;

async function cli(...args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (status) => resolve({ status, out }));
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upload-r2-check-"));
const dir = path.join(tmp, "staged");
const results = [];
async function check(name, fn) {
  bucket.clear();
  hooks.onHead = hooks.onPut = null;
  cdnExtraHeaders = () => ({ "cross-origin-resource-policy": "cross-origin" });
  cdnCustomHandler = null;
  await fn();
  results.push(name);
  console.log(`ok - ${name}`);
}

await check("fresh publish creates every object, manifest last", async () => {
  const { version } = stage(dir);
  const order = [];
  hooks.onPut = (key) => order.push(key);
  const r = await cli("--dir", dir);
  assert.equal(r.status, 0, r.out);
  assert.equal(bucket.size, 4);
  assert.equal(order.at(-1), `playground/${version}/playground-assets.json`);
});

await check("idempotent retry skips matching objects and PUTs nothing", async () => {
  stage(dir);
  assert.equal((await cli("--dir", dir)).status, 0);
  let puts = 0;
  hooks.onPut = () => puts++;
  const r = await cli("--dir", dir);
  assert.equal(r.status, 0, r.out);
  assert.equal(puts, 0);
  assert.match(r.out, /0 uploaded, 4 already present/);
});

await check("same version with different manifest size fails without overwriting", async () => {
  const { version, manifest } = stage(dir, { pretty: true });
  assert.equal((await cli("--dir", dir)).status, 0);
  const compact = stage(dir, { pretty: false });
  assert.notEqual(compact.manifest.length, manifest.length);
  const r = await cli("--dir", dir);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /playground-assets\.json already exists with different metadata/);
  assert.deepEqual(bucket.get(`playground/${version}/playground-assets.json`).body, manifest);
});

await check("conflicting existing asset fails and is never overwritten", async () => {
  const { version } = stage(dir);
  const key = `playground/${version}/b.mjs`;
  bucket.set(key, {
    body: Buffer.from("export default 200;\n"),
    headers: { "content-type": "text/javascript", "cache-control": "public, max-age=31536000, immutable" },
  });
  const r = await cli("--dir", dir);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /b\.mjs already exists with different metadata/);
  assert.equal(bucket.get(key).body.toString(), "export default 200;\n");
  assert.ok(!bucket.has(`playground/${version}/playground-assets.json`));
});

await check("staged payload changed in size between preflight and send is never published", async () => {
  const { version } = stage(dir);
  const file = path.join(dir, version, "b.mjs");
  hooks.onHead = (key) => {
    if (key.endsWith("/b.mjs")) fs.writeFileSync(file, "export default 99999;\n");
  };
  const r = await cli("--dir", dir);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /b\.mjs: \d+ bytes, manifest says/);
  assert.ok(!bucket.has(`playground/${version}/b.mjs`));
  assert.ok(!bucket.has(`playground/${version}/playground-assets.json`));
});

await check("losing a create race to matching metadata counts as present", async () => {
  const { version } = stage(dir);
  const key = `playground/${version}/a.wasm.gz`;
  const bytes = fs.readFileSync(path.join(dir, version, "a.wasm.gz"));
  hooks.onPut = (k) => {
    if (k === key && !bucket.has(key)) {
      bucket.set(key, {
        body: bytes,
        headers: { "content-type": "application/gzip", "cache-control": "public, max-age=31536000, immutable" },
      });
    }
  };
  const r = await cli("--dir", dir);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /3 uploaded, 1 already present/);
});

await check("losing a create race to conflicting size fails without overwriting", async () => {
  const { version } = stage(dir);
  const key = `playground/${version}/a.wasm.gz`;
  hooks.onPut = (k) => {
    if (k === key && !bucket.has(key)) {
      bucket.set(key, {
        body: Buffer.from("garbage!"),
        headers: { "content-type": "application/gzip", "cache-control": "public, max-age=31536000, immutable" },
      });
    }
  };
  const r = await cli("--dir", dir);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /a\.wasm\.gz already exists with different metadata/);
  assert.equal(bucket.get(key).body.toString(), "garbage!");
});

await check("verify-live passes for pinned version and fails for moved titanRevision", async () => {
  const { version } = stage(dir);
  assert.equal((await cli("--dir", dir)).status, 0);
  const ok = await cli("--verify-live", "--version", version, "--titan-revision", REV, "--base", cdnBase);
  assert.equal(ok.status, 0, ok.out);
  const moved = await cli("--verify-live", "--version", version, "--titan-revision", "1".repeat(40), "--base", cdnBase);
  assert.equal(moved.status, 1, moved.out);
  assert.match(moved.out, /was built from Titan 9649f852.*pinned Titan revision is 1{40}/);
  const short = await cli("--verify-live", "--version", version, "--titan-revision", "9649f852", "--base", cdnBase);
  assert.equal(short.status, 1, short.out);
  assert.match(short.out, /must be a full lowercase commit ID/);
});

await check("verify-live reports an unpublished version with exit 3", async () => {
  const r = await cli("--verify-live", "--version", VERSION, "--titan-revision", REV, "--base", cdnBase);
  assert.equal(r.status, 3, r.out);
});

await check("verify-live checks CORP cross-origin and rejects Content-Encoding on application/gzip", async () => {
  const { version } = stage(dir);
  assert.equal((await cli("--dir", dir)).status, 0);
  cdnExtraHeaders = () => ({});
  const noCorp = await cli("--verify-live", "--version", version, "--titan-revision", REV, "--base", cdnBase);
  assert.equal(noCorp.status, 1, noCorp.out);
  assert.match(noCorp.out, /Cross-Origin-Resource-Policy/);
  cdnExtraHeaders = (url) => ({
    "cross-origin-resource-policy": "cross-origin",
    ...(url.endsWith(".gz") ? { "content-encoding": "gzip" } : {}),
  });
  const badCe = await cli("--verify-live", "--version", version, "--titan-revision", REV, "--base", cdnBase);
  assert.equal(badCe.status, 1, badCe.out);
  assert.match(badCe.out, /Content-Encoding.*must be absent/);
});

await check("verify-live --download reproduces schema 3 physical layout", async () => {
  const { version } = stage(dir);
  assert.equal((await cli("--dir", dir)).status, 0);
  const dl = path.join(tmp, "downloaded");
  fs.rmSync(dl, { recursive: true, force: true });
  const ok = await cli("--verify-live", "--version", version, "--titan-revision", REV, "--base", cdnBase, "--download", dl);
  assert.equal(ok.status, 0, ok.out);
  assert.ok(fs.existsSync(path.join(dl, version, "a.wasm.gz")));
  assert.ok(!fs.existsSync(path.join(dl, version, "a.wasm")));
  assert.ok(fs.readFileSync(path.join(dl, version, "a.wasm.gz")).equals(fs.readFileSync(path.join(dir, version, "a.wasm.gz"))));
  assert.ok(fs.readFileSync(path.join(dl, "playground-assets.json")).equals(fs.readFileSync(path.join(dir, "playground-assets.json"))));
});

await check("rejects schema 1, .gz logical paths, >= 25 MiB wireBytes, and gzip payload corruption", async () => {
  stage(dir, { schema: 1 });
  const s1 = await cli("--dir", dir);
  assert.equal(s1.status, 1, s1.out);
  assert.match(s1.out, /schema must be 3/);

  stage(dir, {
    extraRow: { path: "z.wasm.gz", tier: 2, bytes: 1, mime: "application/gzip", encoding: "identity", wireBytes: 1 },
  });
  const gzCollision = await cli("--dir", dir);
  assert.equal(gzCollision.status, 1, gzCollision.out);
  assert.match(gzCollision.out, /must not end in \.gz/);

  stage(dir, {
    extraRow: { path: "z.bin", tier: 2, bytes: 25 * 1024 * 1024, mime: "application/octet-stream", encoding: "gzip", wireBytes: 25 * 1024 * 1024 },
  });
  const cap = await cli("--dir", dir);
  assert.equal(cap.status, 1, cap.out);
  assert.match(cap.out, /wireBytes must be in/);

  // Valid gzip whose decoded length differs from manifest bytes
  const wrongLen = zlib.gzipSync(Buffer.from("tampered"), { level: 9 });
  stage(dir, {
    extraRow: { path: "z.wasm", tier: 2, bytes: 12, mime: "application/wasm", encoding: "gzip", wireBytes: wrongLen.length },
  });
  fs.writeFileSync(path.join(dir, VERSION, "z.wasm.gz"), wrongLen);
  const badDecRes = await cli("--dir", dir);
  assert.equal(badDecRes.status, 1, badDecRes.out);
  assert.match(badDecRes.out, /decoded 8 bytes, manifest says 12/);

  // Truncated gzip stream whose wireBytes match the truncated file
  const trunc = wrongLen.subarray(0, 8);
  stage(dir, {
    extraRow: { path: "z.wasm", tier: 2, bytes: 8, mime: "application/wasm", encoding: "gzip", wireBytes: trunc.length },
  });
  fs.writeFileSync(path.join(dir, VERSION, "z.wasm.gz"), trunc);
  const truncRes = await cli("--dir", dir);
  assert.equal(truncRes.status, 1, truncRes.out);
  assert.match(truncRes.out, /invalid or oversized gzip payload/);

  // Oversized gzip bomb (64 KiB of zeros compressed, manifest claims 16 bytes)
  const bomb = zlib.gzipSync(Buffer.alloc(65536), { level: 9 });
  stage(dir, {
    extraRow: { path: "z.wasm", tier: 2, bytes: 16, mime: "application/wasm", encoding: "gzip", wireBytes: bomb.length },
  });
  fs.writeFileSync(path.join(dir, VERSION, "z.wasm.gz"), bomb);
  const bombRes = await cli("--dir", dir);
  assert.equal(bombRes.status, 1, bombRes.out);
  assert.match(bombRes.out, /invalid or oversized gzip payload/);
});

await check("verify-live cancels oversized chunked CDN stream early without buffering whole body", async () => {
  const { version } = stage(dir);
  assert.equal((await cli("--dir", dir)).status, 0);
  const totalChunks = 20;
  let chunksWritten = 0;
  let closedEarly = false;
  let ended = false;
  let activeRes = null;
  let activeTimer = null;
  const { promise: responseClosed, resolve: resolveClosed } = Promise.withResolvers();
  cdnCustomHandler = (req, res) => {
    if (!req.url.endsWith("/b.mjs")) return false;
    activeRes = res;
    res.writeHead(200, {
      "content-type": "text/javascript",
      "cache-control": "public, max-age=31536000, immutable",
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    });
    const chunk = Buffer.alloc(16384, 0x61);
    const writeNext = () => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(activeTimer);
        activeTimer = null;
        return;
      }
      if (chunksWritten >= totalChunks) {
        clearInterval(activeTimer);
        activeTimer = null;
        res.end();
        return;
      }
      chunksWritten++;
      res.write(chunk);
    };
    res.on("finish", () => { ended = true; });
    res.on("close", () => {
      clearInterval(activeTimer);
      activeTimer = null;
      closedEarly = !res.writableEnded && !ended && chunksWritten < totalChunks;
      resolveClosed();
    });
    writeNext();
    activeTimer = setInterval(writeNext, 50);
    return true;
  };
  let closeTimeout;
  try {
    const r = await cli("--verify-live", "--version", version, "--titan-revision", REV, "--base", cdnBase);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /b\.mjs: response exceeds expected \d+ bytes/);
    await Promise.race([
      responseClosed,
      new Promise((_, reject) => {
        closeTimeout = setTimeout(() => reject(new Error("timed out waiting for server response close")), 2000);
      }),
    ]);
    assert.equal(ended, false, "response must not reach normal EOF");
    assert.equal(closedEarly, true, `expected early response close before EOF (written=${chunksWritten}/${totalChunks})`);
    assert.ok(chunksWritten > 0 && chunksWritten < totalChunks, `expected partial write (${chunksWritten}/${totalChunks})`);
  } finally {
    clearTimeout(closeTimeout);
    clearInterval(activeTimer);
    if (activeRes && !activeRes.destroyed) activeRes.destroy();
  }
});

await check("verify-live enforces pinned cuiRevision, cuiRepo, and top-level SDK/CUI digests", async () => {
  const { version } = stage(dir, { version: "0.7.0-cui", withCui: true });
  assert.equal((await cli("--dir", dir)).status, 0);
  const ok = await cli("--verify-live", "--version", version, "--titan-revision", REV,
    "--cui-revision", CUI_REV, "--cui-repo", "mascarenhas/titan-cui", "--base", cdnBase);
  assert.equal(ok.status, 0, ok.out);
  const movedCui = await cli("--verify-live", "--version", version, "--titan-revision", REV,
    "--cui-revision", "2".repeat(40), "--base", cdnBase);
  assert.equal(movedCui.status, 1, movedCui.out);
  assert.match(movedCui.out, /was built from titan-cui/);
  const badRepo = await cli("--verify-live", "--version", version, "--titan-revision", REV,
    "--cui-revision", CUI_REV, "--cui-repo", "other/titan-cui", "--base", cdnBase);
  assert.equal(badRepo.status, 1, badRepo.out);
  assert.match(badRepo.out, /--cui-repo must be mascarenhas\/titan-cui/);
  // Tampered cui.a digest fails publish before upload.
  stage(dir, { version: "0.7.0-bad", withCui: true, badCuiDigest: true });
  const badPub = await cli("--dir", dir);
  assert.equal(badPub.status, 1, badPub.out);
  assert.match(badPub.out, /decoded SHA-256.*does not match manifest/);
  // Empty/invalid lock: {} fails both publish and verify-live (`P4C-6`).
  stage(dir, { version: "0.7.0-badlock", withCui: true, badCuiLock: true });
  const badLockPub = await cli("--dir", dir);
  assert.equal(badLockPub.status, 1, badLockPub.out);
  assert.match(badLockPub.out, /cui\.lock\.json lock identity fields are missing or invalid/);
  // Mutate the live CDN's cui.lock.json to `{}` and verify `--verify-live` rejects it too.
  const liveLockKey = `playground/${version}/providers/cui/cui.lock.json`;
  const origLock = bucket.get(liveLockKey);
  const badLiveLock = Buffer.from(
    '{"archive":{"path":"cui.a.gz","encoding":"gzip","bytes":11},"catalog":{"path":"cui_catalog.bin","bytes":9},"lock":{}}'.padEnd(origLock.body.length, " "),
  );
  bucket.set(liveLockKey, { ...origLock, body: badLiveLock });
  const badLiveRes = await cli("--verify-live", "--version", version, "--titan-revision", REV,
    "--cui-revision", CUI_REV, "--cui-repo", "mascarenhas/titan-cui", "--base", cdnBase);
  bucket.set(liveLockKey, origLock);
  assert.equal(badLiveRes.status, 1, badLiveRes.out);
  assert.match(badLiveRes.out, /cui\.lock\.json lock identity fields are missing or invalid/);
});
await check("verify-live enforces pinned gpuRevision, gpuRepo, GPU lock/digests, and forbids gpu-capture", async () => {
  const { version } = stage(dir, { version: "0.7.0-gpu", withCui: true, withGpu: true });
  assert.equal((await cli("--dir", dir)).status, 0);
  const ok = await cli("--verify-live", "--version", version, "--titan-revision", REV,
    "--cui-revision", CUI_REV, "--cui-repo", "mascarenhas/titan-cui",
    "--gpu-revision", GPU_REV, "--gpu-repo", "mascarenhas/titan-gpu", "--base", cdnBase);
  assert.equal(ok.status, 0, ok.out);
  const movedGpu = await cli("--verify-live", "--version", version, "--titan-revision", REV,
    "--gpu-revision", "3".repeat(40), "--base", cdnBase);
  assert.equal(movedGpu.status, 1, movedGpu.out);
  assert.match(movedGpu.out, /was built from titan-gpu/);
  const badRepo = await cli("--verify-live", "--version", version, "--titan-revision", REV,
    "--gpu-revision", GPU_REV, "--gpu-repo", "other/titan-gpu", "--base", cdnBase);
  assert.equal(badRepo.status, 1, badRepo.out);
  assert.match(badRepo.out, /--gpu-repo must be mascarenhas\/titan-gpu/);
  // Tampered gpu.a digest fails publish before upload.
  stage(dir, { version: "0.7.0-gpu-bad", withCui: true, withGpu: true, badGpuDigest: true });
  const badPub = await cli("--dir", dir);
  assert.equal(badPub.status, 1, badPub.out);
  assert.match(badPub.out, /decoded SHA-256.*does not match manifest/);
  // Empty/invalid gpu.lock.json fails both publish and verify-live.
  stage(dir, { version: "0.7.0-gpu-badlock", withCui: true, withGpu: true, badGpuLock: true });
  const badLockPub = await cli("--dir", dir);
  assert.equal(badLockPub.status, 1, badLockPub.out);
  assert.match(badLockPub.out, /gpu\.lock\.json lock identity fields are missing or invalid/);
  // Forbidden gpu-capture.bindings.mjs is rejected before upload.
  stage(dir, { version: "0.7.0-gpu-cap", withCui: true, withGpu: true, includeGpuCapture: true });
  const capPub = await cli("--dir", dir);
  assert.equal(capPub.status, 1, capPub.out);
  assert.match(capPub.out, /gpu-capture\.bindings\.mjs/);
  // Mutate the live CDN's gpu.lock.json and verify `--verify-live` rejects it too.
  const liveLockKey = `playground/${version}/providers/gpu/gpu.lock.json`;
  const origLock = bucket.get(liveLockKey);
  const badLiveLock = Buffer.from(
    '{"archive":{"path":"gpu.a.gz","encoding":"gzip","bytes":11},"catalog":{"path":"gpu_catalog.bin","bytes":13},"lock":{}}'.padEnd(origLock.body.length, " "),
  );
  bucket.set(liveLockKey, { ...origLock, body: badLiveLock });
  const badLiveRes = await cli("--verify-live", "--version", version, "--titan-revision", REV,
    "--gpu-revision", GPU_REV, "--gpu-repo", "mascarenhas/titan-gpu", "--base", cdnBase);
  bucket.set(liveLockKey, origLock);
  assert.equal(badLiveRes.status, 1, badLiveRes.out);
  assert.match(badLiveRes.out, /gpu\.lock\.json lock identity fields are missing or invalid/);
});
await check("transient R2 502 on HEAD and PUT retries safely (including 502 after commit -> 412) without retrying 403", async () => {
  const { version } = stage(dir, { version: "0.7.0-retry" });
  const keyA = `playground/${version}/a.wasm.gz`;
  const keyB = `playground/${version}/b.mjs`;
  let headFails = 0;
  let putFailsA = 0;
  let putCommitDropB = 0;
  hooks.onHead = (key, _req, res) => {
    if (key === keyA && headFails < 1) {
      headFails++;
      res.writeHead(502).end("transient head 502");
      return true;
    }
  };
  hooks.onPut = (key, body, req, res) => {
    if (key === keyA && putFailsA < 2) {
      putFailsA++;
      res.writeHead(502).end("<Error><Code>InternalError</Code></Error>");
      return true;
    }
    if (key === keyB && putCommitDropB < 1) {
      putCommitDropB++;
      // Simulate R2 committing the object then dropping the reply with 502.
      bucket.set(key, {
        body,
        headers: { "content-type": req.headers["content-type"], "cache-control": req.headers["cache-control"] },
      });
      res.writeHead(502).end("<Error><Code>InternalError</Code></Error>");
      return true;
    }
  };
  try {
    const res = await cli("--dir", dir);
    assert.equal(res.status, 0, res.out);
    assert.equal(headFails, 1);
    assert.equal(putFailsA, 2);
    assert.equal(putCommitDropB, 1);
    assert.match(res.out, /present\s+playground\/0\.7\.0-retry\/b\.mjs \(created concurrently\)/);
  } finally {
    hooks.onHead = null;
    hooks.onPut = null;
  }
  // 403 Forbidden must fail immediately without retrying.
  stage(dir, { version: "0.7.0-retry-403" });
  let put403Calls = 0;
  hooks.onPut = (_key, _body, _req, res) => {
    put403Calls++;
    res.writeHead(403).end("AccessDenied");
    return true;
  };
  try {
    const res = await cli("--dir", dir);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /HTTP 403/);
    assert.ok(put403Calls <= 4, `expected no retries on 403, saw ${put403Calls}`);
  } finally {
    hooks.onPut = null;
  }
});
s3.close();
cdn.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${results.length} checks passed`);
