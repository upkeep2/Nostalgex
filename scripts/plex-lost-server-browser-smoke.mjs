#!/usr/bin/env node
/**
 * Two Plex servers are on and one of them does not answer the scan: the other's titles are in the
 * guide, and the library is not saved as if it were whole.
 *
 * A library (section) the server did not answer for was already handled this way. A server that
 * failed at its list of libraries was not: what the other server had was saved for 24 hours as the
 * whole library, so the titles of the server that was off for a minute were gone for a day.
 *
 * The real plex-tuner.html, headless, over two stub Plex servers.
 * Needs Playwright (not a dependency): PLAYWRIGHT=/path/to/playwright/index.mjs, or a resolvable
 * `playwright`. Run: `npm run test:plex-lost-server`.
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

const a = await plexServer("server-a", Array.from({ length: 6 }, (_, i) => film(100 + i, `A ${i}`)));
const b = await plexServer("server-b", Array.from({ length: 4 }, (_, i) => film(200 + i, `B ${i}`)));

async function visit(status) {
  b.state.sectionsStatus = status;
  const { ctx, page, logs } = await open([a, b]);
  const loaded = await page.waitForFunction(() => allItemsCache.length > 0 && !document.getElementById("loading-library").getClientRects().length, null, { timeout: 30000 }).then(() => true, () => false);
  await page.waitForTimeout(500);   // the save is not awaited by the page
  const read = () => page.evaluate(async () => {
    const saved = await NostalgexStorage.libraryCache.load().catch(() => null);
    return { items: allItemsCache.length, saved: saved ? saved.items.length : null, cutShort: !!NostalgexLibraryLoad.session.cutShort };
  });
  const first = { loaded, ...await read(), logs: [...logs] };
  // The server is back, and the viewer reloads the page.
  b.state.sectionsStatus = 0;
  await page.reload();
  await page.waitForFunction(() => allItemsCache.length > 0 && !document.getElementById("loading-library").getClientRects().length, null, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(500);
  const second = await read();
  await ctx.close();
  return { first, second };
}

const healthy = await visit(0);
check("both answer: 10 films", healthy.first.items === 10, JSON.stringify(healthy.first));
check("both answer: all 10 are saved", healthy.first.saved === 10, String(healthy.first.saved));
check("both answer: the read ended whole", healthy.first.cutShort === false);

const lost = await visit(500);
check("one server lost: the other's 6 films are in the guide", lost.first.loaded && lost.first.items === 6, JSON.stringify({ ...lost.first, logs: 0 }));
check("one server lost: they are not saved as the whole library", lost.first.saved === null, `${lost.first.saved} saved`);
check("one server lost: the read did not end whole (no GUIDE READY)", lost.first.cutShort === true);
check("one server lost: the server is named in the console", lost.first.logs.some((l) => /lost 1 /.test(l) && /SERVER-B/.test(l)), JSON.stringify(lost.first.logs.filter((l) => /lost|failed/i.test(l))));
check("the server is back: a reload has all 10 films", lost.second.items === 10, String(lost.second.items));
check("the server is back: all 10 are saved", lost.second.saved === 10, String(lost.second.saved));

await browser.close();
a.close(); b.close();
files.close();
if (failures.length) {
  console.error(`plex lost server: ${failures.length} failed, ${passed} passed`);
  for (const f of failures) console.error(`  FAIL ${f}`);
  process.exit(1);
}
console.log(`plex lost server: ${passed} checks passed`);
process.exit(0);
