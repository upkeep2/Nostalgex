#!/usr/bin/env node
/**
 * A Plex sign-in finished on the tuner page is remembered, with every server that was chosen.
 *
 * web-tuner.html saves a sign-in to an account with one server. An account with two or more goes on
 * to the picker in plex-tuner.html, and so does a sign-in started there; those were kept in
 * sessionStorage only, so the viewer signed in again each time the tab or the browser was closed.
 *
 * What this checks, on the real plex-tuner.html, headless, over a stub plex.tv and two Plex servers:
 *   - two servers chosen, browser closed and opened again (localStorage and IndexedDB kept,
 *     sessionStorage gone): signed in, both servers' titles after a rescan, both in Settings;
 *   - web-tuner.html, which a returning viewer lands on, goes to the same place;
 *   - a server switched off in Settings stays off after a restart;
 *   - SIGN OUT leaves no token behind, and the next visit is not signed in;
 *   - a sign-in saved by web-tuner.html, with no list of servers, opens as before.
 *
 * Needs Playwright (not a dependency): PLAYWRIGHT=/path/to/playwright/index.mjs, or a resolvable
 * `playwright`. Run: `npm run test:remember-servers`.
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

const a = await plexServer("server-a", Array.from({ length: 6 }, (_, i) => film(100 + i, `A ${i}`)));
const b = await plexServer("server-b", Array.from({ length: 4 }, (_, i) => film(200 + i, `B ${i}`)));
const USER = "USER-token-1", TOKEN = { "server-a": "A-token-2", "server-b": "B-token-3" };
const resources = [a, b].map((s) => ({
  name: s.name, provides: "server", owned: true, accessToken: TOKEN[s.id], clientIdentifier: s.id, presence: true,
  connections: [{ uri: s.url, protocol: "http", local: true, relay: false }],
}));

async function context(options = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options });
  await ctx.route((u) => !u.hostname.match(/^(127\.0\.0\.1|localhost)$/), (route) => route.abort());
  const json = (body) => ({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" }, body: JSON.stringify(body) });
  await ctx.route(/plex\.tv\/api\/v2\/resources/, (route) => route.fulfill(json(resources)));
  // plex.tv knows the account's own token and refuses a server's.
  await ctx.route(/plex\.tv\/api\/v2\/user/, (route) => {
    const req = route.request();
    const known = req.method() === "OPTIONS" || req.headers()["x-plex-token"] === USER;
    return route.fulfill({ ...json({ id: 1 }), status: known ? 200 : 401 });
  });
  return ctx;
}
/** The browser closed and opened again: a new session with what the old one kept on disk. */
async function restart(ctx) {
  const storageState = await ctx.storageState({ indexedDB: true });
  await ctx.close();
  return context({ storageState });
}
const loaded = (page, count) => page.waitForFunction((n) => typeof allItemsCache !== "undefined" && allItemsCache.length === n
  && !document.getElementById("loading-library").getClientRects().length, count, { timeout: 15000 }).then(() => true, () => false);
const state = (page) => page.evaluate(() => ({
  connected: plexConnected, servers: selectedServers.map((s) => s.name),
  rows: [...document.querySelectorAll("#cfg-server-list-items .cfg-row")].map((r) => r.getAttribute("aria-checked")).join(),
}));
const rescan = async (page) => {
  a.log.length = b.log.length = 0;
  await page.evaluate(() => fetchLibraryFromServer({ cause: "rescan" }));
  return [a, b].map((s) => s.log.filter((u) => u.pathname === "/library/sections/1/all").length).join();
};

/** As web-tuner.html hands over an account with two servers: a plex.tv token and "pick a server". */
async function signIn(page) {
  await page.goto(`${base}/package.json`);
  await page.evaluate((token) => {
    sessionStorage.setItem("plex90_token", token);
    sessionStorage.setItem("plex90_user_token", token);
    sessionStorage.setItem("plex90_pick_server", "1");
  }, USER);
  await page.goto(`${base}/plex-tuner.html`);
}

let ctx = await context();
let page = await ctx.newPage();
await signIn(page);
await page.locator("#server-picker .server-picker-connect").click({ timeout: 20000 });   // both are the viewer's own, so both start on
await page.locator(".library-continue").click({ timeout: 20000 });
check("signed in to two servers: 10 films", await loaded(page, 10), JSON.stringify(await state(page)));

// ── Restart, straight to the tuner. ──
ctx = await restart(ctx);
page = await ctx.newPage();
await page.goto(`${base}/plex-tuner.html`);
const back = await loaded(page, 10);
let s = await state(page);
check("after a restart: still signed in, 10 films", back && s.connected, JSON.stringify(s));
check("after a restart: both servers are on", s.servers.join() === "SERVER-A,SERVER-B", s.servers.join());
check("after a restart: both are listed in Settings, on", s.rows === "true,true", s.rows);
if (back) check("after a restart: a rescan reads both servers", await rescan(page) === "1,1");
check("after a restart: each server is asked with its own token",
  [a, b].every((x) => x.log.length > 0) && await page.evaluate((t) => JSON.stringify(selectedServers.map((x) => x.token)) === JSON.stringify(t), Object.values(TOKEN)));

// ── Restart by way of the start page. ──
ctx = await restart(ctx);
page = await ctx.newPage();
await page.goto(`${base}/web-tuner.html`);
await page.waitForURL(/plex-tuner\.html/, { timeout: 8000 }).catch(() => {});
const viaStart = page.url().includes("plex-tuner.html") && await loaded(page, 10);
s = viaStart ? await state(page) : { servers: [] };
check("by way of web-tuner.html: signed in, both servers on", viaStart && s.servers.join() === "SERVER-A,SERVER-B", `${page.url()} ${JSON.stringify(s)}`);

// ── A server switched off in Settings stays off. ──
if (viaStart) {
  await page.evaluate(() => document.querySelectorAll("#cfg-server-list-items .cfg-row")[0].click());
  await loaded(page, 4);
  ctx = await restart(ctx);
  page = await ctx.newPage();
  await page.goto(`${base}/plex-tuner.html`);
  await loaded(page, 4);
  s = await state(page);
  check("SERVER-A switched off, then a restart: only SERVER-B is on", s.servers.join() === "SERVER-B" && s.rows === "false,true", JSON.stringify(s));

  // ── SIGN OUT leaves nothing. ──
  await page.evaluate(() => signOut());
  await page.waitForTimeout(500);
  const left = JSON.stringify(await ctx.storageState({ indexedDB: true })) + await page.evaluate(() => JSON.stringify({ ...sessionStorage }));
  check("SIGN OUT: no token is left in the browser", ![USER, ...Object.values(TOKEN)].some((t) => left.includes(t)));
  ctx = await restart(ctx);
  page = await ctx.newPage();
  await page.goto(`${base}/plex-tuner.html`);
  await page.waitForTimeout(1500);
  check("SIGN OUT: the next visit is not signed in", (await state(page)).connected === false);
}
await ctx.close();

// ── Two servers chosen, then back to the list from CHOOSE YOUR LIBRARIES and one of them alone. ──
ctx = await context();
page = await ctx.newPage();
await signIn(page);
await page.locator("#server-picker .server-picker-connect").click({ timeout: 20000 });
await page.locator(".library-continue").waitFor({ timeout: 20000 });
await page.keyboard.press("Escape");
await page.locator("#server-picker .setup-row").first().click({ timeout: 20000 });
await page.locator("#server-picker .server-picker-connect").click({ timeout: 20000 });
await loaded(page, 4);
ctx = await restart(ctx);
page = await ctx.newPage();
await page.goto(`${base}/plex-tuner.html`);
check("back to the server list, then SERVER-B alone, then a restart: signed in to it", await loaded(page, 4) && (await state(page)).servers.join() === "SERVER-B", JSON.stringify(await state(page)));
await ctx.close();

// ── What web-tuner.html saves for an account with one server has no list, and opens as before. ──
ctx = await context();
page = await ctx.newPage();
await page.goto(`${base}/package.json`);
await page.evaluate(([url, token, user]) => localStorage.setItem("plex90_saved_auth", JSON.stringify({ backend: "plex", token, userToken: user, serverUrl: url, serverName: "SERVER-A" })), [a.url, TOKEN["server-a"], USER]);
await page.goto(`${base}/plex-tuner.html`);
check("a saved sign-in with one server: its 6 films", await loaded(page, 6), JSON.stringify(await state(page)));
check("a saved sign-in with one server: that server is on", (await state(page)).servers.join() === "SERVER-A");
await ctx.close();

await browser.close();
a.close(); b.close();
files.close();
if (failures.length) {
  console.error(`remember servers: ${failures.length} failed, ${passed} passed`);
  for (const f of failures) console.error(`  FAIL ${f}`);
  process.exit(1);
}
console.log(`remember servers: ${passed} checks passed`);
process.exit(0);
