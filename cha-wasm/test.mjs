// Contract tests for a built cha-wasm/dist/: that it is complete, and that
// worker.js answers the three commands exactly as the Tauri app and cha-web do.
// main.js can't tell the transports apart only if these hold.
//
// No browser: worker.js is a classic script, so it runs in a Node `vm` context
// with `self` and `fetch` stubbed, `fetch` reading straight from dist/.
//
// Usage: cha-wasm/build.sh && node cha-wasm/test.mjs
//        cha-wasm/build.sh --dict-dir cha-wasm/tests/dicts --out DIR \
//          && node cha-wasm/test.mjs DIR --fixture
//
// --fixture adds checks that bundled dictionaries behave as the desktop app's
// dictionaries/ folder does. Each file in tests/dicts exercises one rule of
// cha_core::dictionary::load_dir, which build.sh --dict-dir mirrors: `.hidden`
// and `nested/` are skipped, `empty.txt` yields no list, `beta.words.txt` is
// named `beta.words`, `CAT` dedups into the built-in list, and `chafixshared`
// stays under `alpha`, the first list that has it. Don't add a README there:
// it would be bundled as a dictionary too, as it would on the desktop.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import vm from "node:vm";

const args = process.argv.slice(2);
const fixture = args.includes("--fixture");
const distArg = args.find((a) => !a.startsWith("--"));
const dist = distArg ? join(distArg, "/") : new URL("dist/", import.meta.url).pathname;
let fails = 0;
function check(name, cond, detail = "") {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${name}${cond ? "" : `  ${detail}`}`);
  if (!cond) fails++;
}

// --- dist/ is complete --------------------------------------------------------
const walk = (d) =>
  readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
const built = walk(dist).map((f) => "./" + relative(dist, f));

const index = readFileSync(join(dist, "index.html"), "utf8");
check("index.html carries the wasm transport marker", index.includes('name="cha-transport" content="wasm"'));
check("index.html links the manifest", index.includes('rel="manifest"'));
check("index.html registers the service worker", index.includes('src="pwa.js"'));

const linked = [...index.matchAll(/href="(icons\/[^"]+)"/g)].map((m) => "./" + m[1]);
check("index.html links a tab icon", index.includes('rel="icon"'));
check("every icon index.html links exists", linked.length > 0 && linked.every((i) => built.includes(i)), linked.join(" "));

const sw = readFileSync(join(dist, "sw.js"), "utf8");
check("sw.js has no unfilled placeholders", !sw.includes("__CHA_"));
const files = JSON.parse(sw.match(/const FILES = (\[.*\]);/)[1]);
const missing = built.filter((f) => f !== "./sw.js" && !files.includes(f));
check("sw.js precaches every built file", missing.length === 0, missing.join(" "));
const phantom = files.filter((f) => f !== "./" && !built.includes(f));
check("sw.js precaches nothing that isn't built", phantom.length === 0, phantom.join(" "));

const manifest = JSON.parse(readFileSync(join(dist, "manifest.webmanifest"), "utf8"));
const icons = manifest.icons.map((i) => "./" + i.src);
check("manifest icons exist", icons.every((i) => built.includes(i)), icons.join(" "));

// --- worker.js speaks the protocol ---------------------------------------------
const replies = new Map();
const self = { postMessage: (m) => replies.get(m.id)(m) };
const fetchDist = async (url) => {
  let body;
  try {
    body = readFileSync(join(dist, url));
  } catch {
    return new Response("Not found", { status: 404 }); // as a static host would
  }
  const type = url.endsWith(".wasm") ? "application/wasm" : "text/plain";
  return new Response(body, { headers: { "Content-Type": type } });
};
const ctx = vm.createContext({
  self, fetch: fetchDist, WebAssembly, TextEncoder, TextDecoder, performance,
  console: { log() {}, warn: console.warn }, Uint8Array, Promise, JSON, String,
});
vm.runInContext(readFileSync(join(dist, "worker.js"), "utf8"), ctx);
let id = 0;
const send = (command, args) =>
  new Promise((r) => {
    const i = id++;
    replies.set(i, r);
    self.onmessage({ data: { id: i, command, args } });
  });

let r = await send("platform");
check('platform answers "web"', r.ok && r.value === "web", JSON.stringify(r));
// build.sh pre-renders the layout main.js derives from `platform`; it must be
// the layout of the platform the worker actually reports.
check("index.html's body carries the platform's class", index.includes(`<body class="${r.value}">`));
const helpTag = index.match(/<button[^>]*id="help"[^>]*>/)?.[0] ?? "";
check("the ? button is shown from the start, as on every non-desktop platform", helpTag && !/\bhidden\b/.test(helpTag), helpTag);
r = await send("dict_status");
check("dict_status is null with a word list", r.ok && r.value === null, JSON.stringify(r));
r = await send("search", { pattern: "c.t" });
check("search resolves with a SearchResult", r.ok && r.value.total > 0 && r.value.list_count === (fixture ? 3 : 1), JSON.stringify(r).slice(0, 200));
check("rows carry word/unused/extra", r.ok && ["word", "unused", "extra"].every((k) => k in r.value.groups[0].matches[0]));
r = await send("search", { pattern: "c[at" });
check("a bad pattern rejects with a BARE STRING", !r.ok && typeof r.error === "string" && r.error.length > 0, JSON.stringify(r));
r = await send("search", { pattern: "   " });
check("an empty pattern is an empty result, not an error", r.ok && r.value.total === 0, JSON.stringify(r));
r = await send("search", {});
check("a missing pattern rejects with a string", !r.ok && typeof r.error === "string", JSON.stringify(r));
r = await send("nope");
check("an unknown command rejects with a string", !r.ok && typeof r.error === "string", JSON.stringify(r));

// --- bundled dictionaries (tests/dicts) ----------------------------------------
if (fixture) {
  const words = (rows) => rows.flatMap((g) => g.matches.map((m) => `${g.list}:${m.word}`));
  r = await send("search", { pattern: "chafix*" });
  check(
    "bundled lists are grouped, ordered, and deduped across lists",
    r.ok && words(r.value.groups).join(" ") === "alpha:chafixalpha alpha:chafixshared beta.words:chafixbeta",
    JSON.stringify(r.value?.groups),
  );
  check("empty files yield no list (Built-in, alpha, beta.words)", r.ok && r.value.list_count === 3, r.value?.list_count);
  r = await send("search", { pattern: "cat" });
  check("a word already built in stays under Built-in", r.ok && words(r.value.groups).join(" ") === "Built-in:cat", JSON.stringify(r.value?.groups));
  r = await send("search", { pattern: "eclairfix" });
  check("bundled words fold and keep their accents", r.ok && words(r.value.groups).join(" ") === "alpha:éclairfix", JSON.stringify(r.value?.groups));
  const manifest = JSON.parse(readFileSync(join(dist, "dictionaries.json"), "utf8"));
  check(
    "hidden files, subdirectories are not bundled",
    manifest.map((d) => d.name).join(" ") === "alpha beta.words empty",
    JSON.stringify(manifest),
  );
}

if (fails) {
  console.log(`${fails} FAILED`);
  process.exit(1);
}
console.log("ALL CHA-WASM CONTRACT TESTS PASSED");
