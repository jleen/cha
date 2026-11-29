// The serverless backend's host: runs cha_wasm.wasm off the main thread and
// answers the same three commands the Tauri app and cha-web do. transport.js
// posts {id, command, args}; this replies {id, ok, value} or {id, ok:false,
// error} with `error` a bare string — the shape Tauri's invoke rejects with.
//
// A worker, not the page, because a scan is synchronous: on the main thread a
// slow pattern would freeze typing exactly like the desktop app's main thread
// would (see `#[tauri::command(async)]` in lib.rs).
//
// The word lists are fetched separately from the module so each is cached on
// its own: words.txt as "Built-in", then whatever build.sh --dict-dir bundled,
// listed in order by dictionaries.json. They merge exactly as the desktop app
// merges its embedded list with its dictionaries/ folder — one builder, dedup
// across every list, first seen wins — and a list that fails to load is warned
// about and skipped, as an unreadable file is there.

const enc = new TextEncoder();
const dec = new TextDecoder();

let wasm; // the instance's exports
let dictError = null; // dict_status's answer once loading has settled

function withString(s, f) {
  const bytes = enc.encode(s);
  const ptr = wasm.cha_alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  try {
    return f(ptr, bytes.length);
  } finally {
    wasm.cha_free(ptr, bytes.length);
  }
}

function output() {
  // Re-read memory.buffer every time: any allocation can grow memory, which
  // detaches the old ArrayBuffer.
  const view = new Uint8Array(wasm.memory.buffer, wasm.cha_out_ptr(), wasm.cha_out_len());
  return dec.decode(view);
}

// Resolves to the text, or null — with a warning unless it's simply absent —
// so one missing or broken list never costs the others.
async function fetchText(url, { optional = false } = {}) {
  try {
    const r = await fetch(url);
    if (r.ok) return await r.text();
    if (!(optional && r.status === 404)) console.warn(`cha: could not load ${url}: ${r.status}`);
  } catch (e) {
    console.warn(`cha: could not load ${url}: ${e}`);
  }
  return null;
}

const ready = (async () => {
  const [module, words, manifest] = await Promise.all([
    // instantiateStreaming insists on `Content-Type: application/wasm`, which
    // not every static host sends; fall back to buffering rather than failing.
    WebAssembly.instantiateStreaming(fetch("cha_wasm.wasm"), {}).catch(async () =>
      WebAssembly.instantiate(await (await fetch("cha_wasm.wasm")).arrayBuffer(), {}),
    ),
    fetchText("words.txt", { optional: true }),
    fetchText("dictionaries.json", { optional: true }),
  ]);
  wasm = module.instance.exports;

  let extra = [];
  try {
    extra = manifest ? JSON.parse(manifest) : [];
  } catch (e) {
    console.warn(`cha: ignoring malformed dictionaries.json: ${e}`);
  }
  const lists = [{ name: "Built-in", text: words }];
  const texts = await Promise.all(extra.map((d) => fetchText(d.file)));
  extra.forEach((d, i) => lists.push({ name: d.name, text: texts[i] }));

  const t0 = performance.now();
  wasm.cha_begin();
  for (const { name, text } of lists) {
    if (text === null) continue;
    withString(name, (np, nn) => withString(text, (tp, tn) => wasm.cha_add(np, nn, tp, tn)));
  }
  const count = wasm.cha_finish();
  console.log(`cha: loaded ${count} words in ${(performance.now() - t0).toFixed(0)} ms`);
  if (count === 0) dictError = "No word list found. This build of Cha shipped without one.";
})();

const commands = {
  platform: () => "web",
  dict_status: () => dictError,
  search: ({ pattern }) => {
    // Tauri and cha-web both reject a missing argument; TextEncoder would
    // quietly encode `undefined` as an empty search instead.
    if (typeof pattern !== "string") throw "search: missing string argument `pattern`";
    const code = withString(pattern, (p, n) => wasm.cha_search(p, n));
    const text = output();
    if (code !== 0) throw text;
    return JSON.parse(text);
  },
};

// Commands that answer without the word list. `platform` is one so the page can
// lay itself out (body.web's column width, the ? button) at once instead of
// after the load; main.js waits on dict_status for that, and says so.
const immediate = new Set(["platform"]);

self.onmessage = async ({ data: { id, command, args } }) => {
  try {
    const handler = commands[command];
    if (!handler) throw `Unknown command: ${command}`;
    if (!immediate.has(command)) await ready;
    self.postMessage({ id, ok: true, value: handler(args ?? {}) });
  } catch (e) {
    self.postMessage({ id, ok: false, error: typeof e === "string" ? e : String(e) });
  }
};
