// Trusted leaf command for Titan browser `os.spawn("pipe-worker", ...)`.
// Fixed line/total/TAG bounds in "filter" mode; pre-READY signal arming in "daemon".

const MAX_LINE_BYTES = 4096;
const MAX_STDIN_TOTAL_BYTES = 65536;
const MAX_TAG_BYTES = 32;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

async function finish(out, err, code, msg) {
  if (msg) await Promise.allSettled([err.write(encoder.encode(msg))]);
  await Promise.allSettled([out.close(), err.close()]);
  return code;
}

async function runFilter(ctx, out, err) {
  const tag = ctx.env.TAG || 'filter';
  const reader = ctx.stdin.getReader();
  const abort = async msg => {
    await Promise.allSettled([reader.cancel(msg)]);
    return finish(out, err, 65, `[error] ${msg}\n`);
  };
  if (tag.length > MAX_TAG_BYTES || encoder.encode(tag).byteLength > MAX_TAG_BYTES) {
    return abort(`TAG exceeds ${MAX_TAG_BYTES} bytes`);
  }
  const buf = new Uint8Array(MAX_LINE_BYTES);
  let lineLen = 0, totalBytes = 0, lines = 0;
  const emit = async () => {
    let text;
    try { text = decoder.decode(buf.subarray(0, lineLen)); }
    catch { return false; }
    lineLen = 0;
    await out.write(encoder.encode(`[${tag}:${++lines}] ${text.toUpperCase()}\n`));
    return true;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (totalBytes + value.byteLength > MAX_STDIN_TOTAL_BYTES) return abort(`stdin exceeds ${MAX_STDIN_TOTAL_BYTES} bytes`);
    totalBytes += value.byteLength;
    for (let start = 0; start < value.byteLength;) {
      const nl = value.indexOf(0x0a, start);
      const end = nl === -1 ? value.byteLength : nl;
      const seg = end - start;
      if (lineLen + seg > MAX_LINE_BYTES) return abort(`line exceeds ${MAX_LINE_BYTES} bytes`);
      if (seg > 0) { buf.set(value.subarray(start, end), lineLen); lineLen += seg; }
      if (nl === -1) break;
      if (!await emit()) return abort('invalid utf-8');
      start = nl + 1;
    }
  }
  if (lineLen > 0 && !await emit()) return abort('invalid utf-8');
  return finish(out, err, 0, `[filter] tag=${tag} lines=${lines} bytes=${totalBytes}\n`);
}

async function runDaemon(ctx, out, err) {
  let caught = ctx.signal.aborted ? (ctx.signal.reason?.signal ?? 'term') : null;
  let resolveSig;
  const signalArmed = new Promise(resolve => { resolveSig = resolve; });
  const off = ctx.onSignal(name => { caught = name; resolveSig(); });
  if (ctx.signal.aborted) resolveSig();
  else {
    ctx.signal.addEventListener('abort', () => resolveSig(), { once: true });
    try { await out.write(encoder.encode('READY\n')); }
    catch (e) { if (!ctx.signal.aborted) throw e; }
  }
  await signalArmed;
  off();
  await finish(out, err, 0, `[daemon:sig] ${caught ?? ctx.signal.reason?.signal ?? 'term'}\n`);
  throw ctx.signal.reason;
}

export default async function pipeWorker(ctx) {
  const out = ctx.stdout.getWriter(), err = ctx.stderr.getWriter();
  if (ctx.args[1] === 'filter') return runFilter(ctx, out, err);
  if (ctx.args[1] === 'daemon') return runDaemon(ctx, out, err);
  return finish(out, err, 64, `[error] unknown mode: ${ctx.args[1] ?? ''}\n`);
}
