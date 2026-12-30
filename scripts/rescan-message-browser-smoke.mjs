#!/usr/bin/env node
/**
 * The line under RESCAN LIBRARY says how the last rescan went, once, in the real plex-tuner.html (headless).
 *
 * The result was put in front of whatever the line said, and what it said was the last result: "Done. Done. Done. Pull a fresh copy..." after three
 * rescans, and "Done. The rescan did not finish." after one that failed and one that did not.
 *
 * Needs Playwright (not a dependency): PLAYWRIGHT=/path/to/playwright/index.mjs, or a resolvable `playwright`.
 * Run: `npm run test:rescan-message`.
 */
import http from "node:http";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";

const { chromium } = await import(process.env.PLAYWRIGHT || "playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const GENRES = ["Action", "Comedy", "Drama", "Thriller", "Horror", "Romance", "Science Fiction", "Adventure", "Animation", "Family"];
const film = (i) => ({
  ratingKey: String(1000 + i), title: `Film ${i}`, summary: "", year: 1950 + (i % 75), duration: (80 + (i % 60)) * 60000, type: "movie", addedAt: 1600000000 + i,
  contentRating: ["G", "PG", "PG-13", "R"][i % 4], Genre: [{ tag: GENRES[i % 10] }, { tag: GENRES[(i * 7 + 1) % 10] }],
  Media: [{ container: "mp4", videoResolution: "720", bitrate: 2000, videoCodec: "h264", audioCodec: "aac", Part: [{ key: `/library/parts/${i}/file.mp4` }] }],
});
const library = Array.from({ length: 900 }, (_, i) => film(i));
const state = { sectionsStatus: 200, identity: true };
const plex = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, "http://x");
  const json = (o) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(o)); };
  if (u.pathname === "/identity") return state.identity ? json({ MediaContainer: { machineIdentifier: "stub-machine", version: "1.43.4" } }) : (res.writeHead(503), res.end());
  if (u.pathname === "/library/sections") {
    if (state.sectionsStatus !== 200) { res.writeHead(state.sectionsStatus); return res.end("{}"); }
    return json({ MediaContainer: { Directory: [{ key: "1", title: "Movies", type: "movie", updatedAt: 1 }] } });
  }
  if (u.pathname === "/library/sections/1/all") {
    const start = Number(u.searchParams.get("X-Plex-Container-Start") || 0), size = Number(u.searchParams.get("X-Plex-Container-Size") || library.length);
    const rows = library.slice(start, start + size);
    return json({ MediaContainer: { size: rows.length, totalSize: library.length, Metadata: rows } });
  }
  if (u.pathname.includes("/transcode/") || u.pathname.startsWith("/library/parts/")) { res.writeHead(404); return res.end(); }
  return json({ MediaContainer: { size: 0, Metadata: [] } });
});
await new Promise((r) => plex.listen(0, "127.0.0.1", r));
const plexUrl = `http://127.0.0.1:${plex.address().port}`;

const types = { ".html": "text/html", ".js": "text/javascript", ".cjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const files = http.createServer((req, res) => {
  const p = normalize(join(root, decodeURIComponent(req.url.split("?")[0])));
  if (!p.startsWith(root) || !existsSync(p) || statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  let body = readFileSync(p);
  if (p.endsWith("plex-tuner.html")) {
    body = body.toString().replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/hls\.js[^>]*><\/script>/, "<script>window.Hls = { isSupported: () => false };</script>")
      .replace(/%VITE_[A-Z_]+%/g, "");
  }
  res.writeHead(200, { "Content-Type": types[extname(p)] || "application/octet-stream" });
  res.end(body);
});
await new Promise((r) => files.listen(0, "127.0.0.1", r));

let passed = 0;
const failures = [];
const check = (label, ok, detail = "") => { if (ok) passed += 1; else failures.push(`${label}${detail ? `: ${detail}` : ""}`); };

const browser = await chromium.launch({ headless: true });
const errors = [];
/** The tuner, signed in as a saved login leaves it (one server, whose id was never kept), with the guide up. */
async function open(options = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, ...options });
  await ctx.route((u) => !u.hostname.match(/^(127\.0\.0\.1|localhost)$/), (route) => route.abort());
  await ctx.addInitScript((url) => {
    if (!location.pathname.endsWith("plex-tuner.html") || sessionStorage.getItem("nx-seeded")) return;
    sessionStorage.setItem("nx-seeded", "1");
    localStorage.setItem("nostalgex_library_selection_seen", "1");
    localStorage.setItem("plex90_saved_auth", JSON.stringify({ token: "t", serverUrl: url, serverName: "stub", backend: "plex", userToken: "t" }));
  }, plexUrl);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  await page.goto(`http://127.0.0.1:${files.address().port}/plex-tuner.html`);
  await page.waitForFunction(() => typeof allItemsCache !== "undefined" && allItemsCache.length === 900 && currentChannel
    && CHANNELS.filter((c) => c.enabled && !c.weather && c.schedule && c.schedule[0]).length > 5, null, { timeout: 30000 });
  await page.evaluate(() => { playCurrentItem = async () => {}; });
  return { ctx, page };
}

try {
  const { ctx, page } = await open();
  const REST = "Pull a fresh copy of your library after adding content";
  const line = () => page.evaluate(() => document.getElementById("cfg-rescan-desc").textContent.trim());
  await page.evaluate(() => showConfig());
  check("before a rescan the line says what the button does", (await line()) === REST, await line());
  const rescan = async () => { await page.evaluate(() => rescanLibrary()); return line(); };
  const first = await rescan();
  check("after a rescan", first === `Done. ${REST}`, first);
  const second = await rescan();
  check("after a second one it says so once", second === `Done. ${REST}`, second);
  state.sectionsStatus = 500;
  const failed = await rescan();
  check("after one that failed, only that", failed === `The rescan did not finish. ${REST}`, failed);
  state.sectionsStatus = 200;
  const again = await rescan();
  check("and after the next good one, only that", again === `Done. ${REST}`, again);
  const during = await page.evaluate(async () => { const p = rescanLibrary(); const t = document.getElementById("cfg-rescan-desc").textContent; await p; return t; });
  check("while it runs it says it is reading", /^Reading your library/.test(during), during);
  await ctx.close();
  check("no page errors", errors.length === 0, errors.join(" | "));
} catch (err) {
  failures.push(`flow stopped: ${String(err.message || err).split("\n")[0]}`);
} finally {
  await browser.close(); plex.close(); files.close();
}
if (failures.length) { console.error(`rescan message: ${failures.length} failed, ${passed} passed`); for (const f of failures) console.error("  FAIL " + f); process.exit(1); }
console.log(`rescan message: ${passed} checks passed`);
process.exit(0);
