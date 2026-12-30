#!/usr/bin/env node
/**
 * A Plex section that fails no longer takes the guide with it, and a scan that reads nothing is
 * an error, not an empty guide (the Apple TV's 1.0.30 rule, N-039).
 *
 * The real plex-tuner.html, headless, against a Plex-shaped stub whose sections can fail. It
 * checks, each in a fresh browser:
 *   - one of two sections answers 500: the other's films load, there is no error screen, and the
 *     library is not saved as if it were whole (the next visit reads it again);
 *   - both answer 500: the page shows its error and not the "no content" screen;
 *   - a section answers 401: the scan ends with the error, as a lost sign-in should;
 *   - a healthy server loads both sections and the library is saved;
 *   - a show whose episodes fail once is read again, and lands where the server lists it;
 *   - a show that fails twice is named, the rest load, and the library is saved as incomplete:
 *     the next visit opens on it at once and reads the server again behind the guide;
 *   - every show failing is the error, not the "no content" screen.
 * The Jellyfin and Emby side is scripts/nostalgex-scan-failures-smoke.mjs.
 * Negative control: TUNER_ROOT=/path runs another checkout (origin/main), which must fail.
 *
 * Needs Playwright (not a dependency): PLAYWRIGHT=/path/to/playwright/index.mjs, or a
 * resolvable `playwright`. Run: `npm run test:plex-section-failures`. Headless only.
 */
import http from "node:http";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";

const { chromium } = await import(process.env.PLAYWRIGHT || "playwright");
const root = process.env.TUNER_ROOT ? resolve(process.env.TUNER_ROOT) : fileURLToPath(new URL("../", import.meta.url));

const film = (key, n) => ({
  ratingKey: String(key), title: `Film ${key}`, summary: "", year: 1985 + (n % 10), duration: 5400000, type: "movie",
  addedAt: Math.floor(Date.now() / 1000), Genre: [{ tag: "Action" }],
  Media: [{ container: "mp4", videoResolution: "720", bitrate: 2000, videoCodec: "h264", audioCodec: "aac", Part: [{ key: `/library/parts/${key}/file.mp4` }] }],
});
const sections = [{ key: "1", title: "Movies", type: "movie" }, { key: "2", title: "Classics", type: "movie" }];
const held = { "1": Array.from({ length: 6 }, (_, i) => film(100 + i, i)), "2": Array.from({ length: 4 }, (_, i) => film(200 + i, i)) };

const SHOWS = ["500", "501", "502"];
const episode = (show, n) => ({
  ratingKey: `${show}${n}`, title: `Episode ${n}`, duration: 1320000, parentIndex: 1, index: n, type: "episode", Media: film(`${show}${n}`, n).Media,
});
const showSection = { key: "3", title: "TV Shows", type: "show" };
held["3"] = SHOWS.map((key) => ({ ratingKey: key, title: `Show ${key}`, type: "show", year: 1990, Genre: [{ tag: "Comedy" }] }));

let plan = {};   // section key -> HTTP status for its pages
let listed = sections;   // the libraries the server has
let showFailures = {};   // show key -> how many more times its episodes answer 500
let showReads = [];      // the shows whose episodes were asked for, in order
const plex = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, "http://x");
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/identity") return res.end(JSON.stringify({ MediaContainer: { machineIdentifier: "lab-plex", version: "1.43.4" } }));
  if (url.pathname === "/library/sections") return res.end(JSON.stringify({ MediaContainer: { Directory: listed } }));
  const all = url.pathname.match(/^\/library\/sections\/(\d+)\/all$/);
  if (all) {
    const status = plan[all[1]] || 200;
    if (status !== 200) { res.writeHead(status); return res.end("{}"); }
    const list = held[all[1]];
    const start = Number(url.searchParams.get("X-Plex-Container-Start") || 0);
    const size = Number(url.searchParams.get("X-Plex-Container-Size") || list.length);
    return res.end(JSON.stringify({ MediaContainer: { size: list.slice(start, start + size).length, totalSize: list.length, Metadata: list.slice(start, start + size) } }));
  }
  const leaves = url.pathname.match(/^\/library\/metadata\/(\d+)\/allLeaves$/);
  if (leaves) {
    showReads.push(leaves[1]);
    if (showFailures[leaves[1]] > 0) { showFailures[leaves[1]] -= 1; res.writeHead(500); return res.end("{}"); }
    const list = [1, 2, 3, 4].map((n) => episode(leaves[1], n));
    return res.end(JSON.stringify({ MediaContainer: { size: list.length, totalSize: list.length, Metadata: list } }));
  }
  res.end(JSON.stringify({ MediaContainer: { size: 0, Metadata: [] } }));
});
const types = { ".html": "text/html", ".js": "text/javascript", ".cjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".woff2": "font/woff2" };
const files = http.createServer((req, res) => {
  const p = normalize(join(root, decodeURIComponent(req.url.split("?")[0])));
  if (!p.startsWith(root) || !existsSync(p) || statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  let body = readFileSync(p);
  if (p.endsWith("plex-tuner.html")) body = body.toString().replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/hls\.js[^>]*><\/script>/, "<script>window.Hls = { isSupported: () => false };</script>");
  res.writeHead(200, { "Content-Type": types[extname(p)] || "application/octet-stream" });
  res.end(body);
});
await new Promise((r) => plex.listen(0, "127.0.0.1", r));
await new Promise((r) => files.listen(0, "127.0.0.1", r));
const api = `http://127.0.0.1:${plex.address().port}`;
const base = `http://127.0.0.1:${files.address().port}`;

let passed = 0;
const failures = [];
const check = (label, ok, detail = "") => { if (ok) passed += 1; else failures.push(`${label}${detail ? `: ${detail}` : ""}`); };

const browser = await chromium.launch({ headless: true });
async function newViewer() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route((u) => !u.hostname.match(/^(127\.0\.0\.1|localhost)$/), (route) => route.abort());
  await ctx.addInitScript(([url]) => {
    if (location.pathname.endsWith("plex-tuner.html") && !sessionStorage.getItem("nx-seeded")) {
      sessionStorage.setItem("nx-seeded", "1");
      localStorage.setItem("plex90_saved_auth", JSON.stringify({ token: "t", serverUrl: url, serverName: "lab", backend: "plex", userToken: "t" }));
    }
  }, [api]);
  return ctx;
}
/** One visit. A viewer passed in keeps their saved library, and is left open for the next visit. */
async function visit(failing, viewer = null, until = null) {
  plan = failing;
  const ctx = viewer || await newViewer();
  const page = await ctx.newPage();
  const logs = [];
  page.on("console", (m) => { if (m.type() === "warning") logs.push(m.text()); });
  await page.goto(`${base}/plex-tuner.html`);
  // Done = items in the guide, or the error line, or the empty screen.
  await page.waitForFunction(() =>
    (typeof allItemsCache !== "undefined" && allItemsCache.length > 0)
    || document.getElementById("plex-error-label").style.display === "block"
    || document.getElementById("plex-empty").style.display === "flex", null, { timeout: 30000 }).catch(() => {});
  // A visit that opens on the saved copy reads the server behind the guide, and a busy machine takes its time to begin.
  for (let i = 0; until && !until() && i < 150; i++) await page.waitForTimeout(100);
  await page.waitForTimeout(1500);
  const state = await page.evaluate(async () => ({
    items: typeof allItemsCache !== "undefined" ? allItemsCache.length : -1,
    errorShown: document.getElementById("plex-error-label").style.display === "block",
    errorText: document.getElementById("plex-error-label").textContent,
    emptyShown: document.getElementById("plex-empty").style.display === "flex",
    saved: !!(await NostalgexStorage.libraryCache.load().catch(() => null)),
    // What the next visit would find: the saved titles in order, and whether it would read the server again.
    next: await loadLibraryCache(true).then((c) => c && { titles: c.items.map((i) => String(i.ratingKey)), stale: c.stale }),
    titles: typeof allItemsCache !== "undefined" ? allItemsCache.map((i) => String(i.ratingKey)) : [],
    cutShort: NostalgexLibraryLoad.session.cutShort,
  }));
  if (viewer) await page.close(); else await ctx.close();
  return { ...state, logs };
}

const healthy = await visit({});
check("healthy: both sections load (10 films)", healthy.items === 10, String(healthy.items));
check("healthy: no error, no empty screen", !healthy.errorShown && !healthy.emptyShown);
check("healthy: the library is saved", healthy.saved === true);

const oneLost = await visit({ "2": 500 });
check("one section lost: the other section's 6 films load", oneLost.items === 6, String(oneLost.items));
check("one section lost: no error screen", !oneLost.errorShown && !oneLost.emptyShown, oneLost.errorText);
check("one section lost: the library is not saved as whole", oneLost.saved === false);
check("one section lost: the loss is named in the console", oneLost.logs.some((l) => /lost 1 section/.test(l) && /Classics/.test(l)), JSON.stringify(oneLost.logs.slice(-3)));

const allLost = await visit({ "1": 500, "2": 500 });
check("every section lost: the error line shows", allLost.errorShown === true, JSON.stringify({ items: allLost.items, empty: allLost.emptyShown }));
check("every section lost: not the 'no content' screen", allLost.emptyShown === false);
check("every section lost: nothing is saved", allLost.saved === false);

const refused = await visit({ "1": 401, "2": 401 });
check("sign-in refused: the error line shows", refused.errorShown === true, JSON.stringify({ items: refused.items, empty: refused.emptyShown }));
check("sign-in refused: not the 'no content' screen", refused.emptyShown === false);

// ── Shows: each one's episodes are a request of their own, and any of them can fail ──
listed = [...sections, showSection];
const order = (r) => r.titles.join();
const readsOf = (key) => showReads.filter((k) => k === key).length;

showReads = [];
const allShows = await visit({});
check("shows, healthy: 10 films and 12 episodes load", allShows.items === 22, String(allShows.items));
check("shows, healthy: each show is read once", SHOWS.every((k) => readsOf(k) === 1), showReads.join());
check("shows, healthy: saved whole", allShows.next && allShows.next.stale === false && !allShows.cutShort, JSON.stringify(allShows.next && allShows.next.stale));

showReads = [];
showFailures = { 500: 1, 501: 1 };
const blip = await visit({});
check("shows that fail once: every title loads", blip.items === 22, String(blip.items));
check("shows that fail once: the titles are in the server's order, which the schedule is built from", order(blip) === order(allShows), order(blip));
check("shows that fail once: saved whole", blip.next && blip.next.stale === false && !blip.cutShort, JSON.stringify(blip.next && blip.next.stale));
check("shows that fail once: read twice, the healthy one once", readsOf("500") === 2 && readsOf("501") === 2 && readsOf("502") === 1, showReads.join());

const viewer = await newViewer();
showReads = [];
showFailures = { 501: 99 };
const lost = await visit({}, viewer);
check("a show lost: the other 18 titles load", lost.items === 18 && !lost.errorShown && !lost.emptyShown, String(lost.items));
check("a show lost: it is tried twice, no more", readsOf("501") === 2, showReads.join());
check("a show lost: the loss is named in the console", lost.logs.some((l) => /lost 1 show/.test(l) && /Show 501/.test(l)), JSON.stringify(lost.logs.slice(-3)));
check("a show lost: GUIDE READY is not announced", lost.cutShort === true);
check("a show lost: what was read is saved, and due to be read again", lost.next && lost.next.titles.length === 18 && lost.next.stale === true, JSON.stringify(lost.next));

showReads = [];
const stillLost = await visit({}, viewer, () => readsOf("501") >= 2);
check("still lost on the next visit: the guide opens and the server is read again", stillLost.items === 18 && readsOf("501") === 2, `${stillLost.items}, ${showReads.join()}`);
check("still lost on the next visit: still due to be read again", stillLost.next && stillLost.next.stale === true, JSON.stringify(stillLost.next && stillLost.next.stale));

showFailures = {};
showReads = [];
const back = await visit({}, viewer, () => readsOf("501") >= 1);
check("the show answers again: the next visit has every title", back.items === 22 && order(back) === order(allShows), String(back.items));
check("the show answers again: saved whole", back.next && back.next.titles.length === 22 && back.next.stale === false, JSON.stringify(back.next && back.next.stale));
await viewer.close();

listed = [showSection];
showFailures = { 500: 99, 501: 99, 502: 99 };
const noShows = await visit({});
check("every show lost: the error line shows, not the 'no content' screen", noShows.errorShown === true && noShows.emptyShown === false, JSON.stringify({ items: noShows.items, empty: noShows.emptyShown }));
check("every show lost: nothing is saved", noShows.saved === false);

await browser.close();
plex.close();
files.close();
if (failures.length) {
  console.error(`plex section failures: ${failures.length} failed, ${passed} passed`);
  for (const f of failures) console.error(`  FAIL ${f}`);
  process.exit(1);
}
console.log(`plex section failures: ${passed} checks passed`);
process.exit(0);
