#!/usr/bin/env node
/**
 * Two Plex servers and a music video library: when the music lookup ends, every channel keeps the
 * titles it had.
 *
 * The lookup (MusicBrainz, after the first channel is on) puts the new titles into each channel's
 * pool. It found a pool's title in the library by ratingKey alone, and a Plex ratingKey is only
 * unique on its own server: a title from the second server was replaced by whatever the first server
 * has under the same number, on every channel, music or not.
 *
 * The real plex-tuner.html, headless, over two stub Plex servers whose ratingKeys overlap.
 * Needs Playwright (not a dependency): PLAYWRIGHT=/path/to/playwright/index.mjs, or a resolvable
 * `playwright`. Run: `npm run test:music-two-servers`.
 */
import http from "node:http";
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";

const { chromium } = await import(process.env.PLAYWRIGHT || "playwright");
const root = fileURLToPath(new URL("../", import.meta.url));

let passed = 0;
const failures = [];
const check = (label, ok, detail = "") => { if (ok) passed += 1; else failures.push(`${label}${detail ? `: ${detail}` : ""}`); };

/** A Plex server with one movie library. `state` can be changed while it runs. */
async function plexServer(id, films, state = {}) {
  const log = [];
  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    const url = new URL(req.url, "http://x");
    log.push(url);
    res.setHeader("Content-Type", "application/json");
    const answer = (container) => res.end(JSON.stringify({ MediaContainer: container }));
    if (url.pathname === "/identity") {
      if (state.identityMs) await new Promise((r) => setTimeout(r, state.identityMs));
      return answer({ machineIdentifier: id, version: "1.43.4" });
    }
    if (url.pathname === "/library/sections") {
      if (state.sectionsStatus) { res.writeHead(state.sectionsStatus); return res.end("{}"); }
      return answer({ Directory: [{ key: "1", title: "Movies", type: "movie" }] });
    }
    if (url.pathname === "/library/sections/1/all") return answer({ size: films.length, totalSize: films.length, Metadata: films });
    return answer({ size: 0, Metadata: [] });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { id, name: id.toUpperCase(), url: `http://127.0.0.1:${server.address().port}`, log, state, close: () => server.close() };
}
const film = (key, title, more = {}) => ({
  ratingKey: String(key), title, summary: "", year: 1988, duration: 5400000, type: "movie", viewCount: 5, addedAt: 1700000000,
  Genre: [{ tag: "Action" }],
  Media: [{ container: "mp4", videoResolution: "720", bitrate: 2000, videoCodec: "h264", audioCodec: "aac", Part: [{ key: `/library/parts/${key}/file.mp4` }] }],
  ...more,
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
await new Promise((r) => files.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${files.address().port}`;
const browser = await chromium.launch({ headless: true });

/** Opens the tuner signed in to both servers, as in the tab they were chosen in. */
async function open(servers) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route((u) => !u.hostname.match(/^(127\.0\.0\.1|localhost)$/), (route) => route.abort());
  const chosen = servers.map((s) => ({ name: s.name, url: s.url, token: "t", connections: [{ uri: s.url, protocol: "http", local: true }], machineIdentifier: s.id }));
  await ctx.addInitScript(([list]) => {
    if (sessionStorage.getItem("nx-seeded")) return;
    sessionStorage.setItem("nx-seeded", "1");
    localStorage.setItem("nostalgex_library_selection_seen", "1");
    sessionStorage.setItem("plex90_token", "t");
    sessionStorage.setItem("plex90_server_url", list[0].url);
    sessionStorage.setItem("plex90_server_name", list[0].name);
    sessionStorage.setItem("plex90_selected_servers", JSON.stringify(list));
  }, [chosen]);
  const page = await ctx.newPage();
  const logs = [];
  page.on("console", (m) => logs.push(m.text()));
  await page.goto(`${base}/plex-tuner.html`);
  return { ctx, page, logs };
}

// A: 1980s action films 1 to 8. B: 1980s comedies under the same numbers, and one music video.
const a = await plexServer("server-a", Array.from({ length: 8 }, (_, i) => film(1 + i, `Action ${i}`)));
const b = await plexServer("server-b", [
  ...Array.from({ length: 8 }, (_, i) => film(1 + i, `Comedy ${i}`, { Genre: [{ tag: "Comedy" }], year: 1989 })),
  film(50, "Some Band - Some Song", { duration: 240000, Genre: [{ tag: "Music" }] }),
]);

const { ctx, page } = await open([a, b]);
// The lookup is held until the pools have been noted, then answered with one recording.
let release;
const held = new Promise((r) => { release = r; });
await ctx.route(/musicbrainz\.org/, async (route) => {
  await held;
  const recording = { id: "mb1", title: "Some Song", score: 100, "artist-credit": [{ name: "Some Band, Live" }], tags: [{ name: "rock" }], releases: [{ date: "1987-01-01" }] };
  const body = /\/recording\/mb1/.test(route.request().url()) ? recording : { recordings: [recording] };
  await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" }, body: JSON.stringify(body) });
});
await page.evaluate(() => localStorage.setItem("nostalgex_enabled_bundles", JSON.stringify(["nostalgex", "high-rotation"])));
await page.reload();
const loaded = await page.waitForFunction(() => allItemsCache.length === 17 && !document.getElementById("loading-library").getClientRects().length, null, { timeout: 30000 }).then(() => true, () => false);
check("both servers are read: 17 titles", loaded, String(await page.evaluate(() => allItemsCache.length)));

const pools = () => page.evaluate(() => Object.fromEntries(CHANNELS.filter((c) => c.itemPool && c.itemPool.length)
  .map((c) => [c.name, c.itemPool.map((i) => `${i.serverID} ${i.ratingKey} ${i.librarySource === "musicVideo" ? "video" : i.title}`).sort()])));
const before = await pools();
const all = Object.values(before).flat();
check("the channels hold titles from both servers (the check can see a swap)", all.some((t) => /Action/.test(t)) && all.some((t) => /Comedy/.test(t)), JSON.stringify(Object.keys(before)));

release();
const found = await page.waitForFunction(() => allItemsCache.some((i) => i.artist === "Some Band, Live"), null, { timeout: 30000 }).then(() => true, () => false);
await page.waitForTimeout(300);
check("the lookup ended and named the music video", found);
const after = await pools();
const moved = Object.keys(before).filter((name) => JSON.stringify(before[name]) !== JSON.stringify(after[name]));
check("every channel has the titles it had", moved.length === 0, moved.slice(0, 2).map((n) => `${n}: ${before[n]} -> ${after[n]}`).join(" | "));
const inPools = await page.evaluate(() => CHANNELS.flatMap((c) => c.itemPool || []).filter((i) => i.ratingKey === "50").map((i) => i.artist));
check("a channel that has the music video shows its new artist", inPools.every((x) => x === "Some Band, Live"), JSON.stringify(inPools));
await ctx.close();

await browser.close();
a.close(); b.close();
files.close();
if (failures.length) {
  console.error(`music two servers: ${failures.length} failed, ${passed} passed`);
  for (const f of failures) console.error(`  FAIL ${f}`);
  process.exit(1);
}
console.log(`music two servers: ${passed} checks passed`);
process.exit(0);
