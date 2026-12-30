#!/usr/bin/env node
/**
 * Two Plex servers with music videos: each video keeps its own looked-up name.
 *
 * What MusicBrainz and Deezer say about a video is kept in the browser under the video's ratingKey. A Plex ratingKey is only unique on its own
 * server, so with two servers on, video 50 of the second was never looked up and was shown under the name, artist and genres of video 50 of the
 * first.
 *
 *   1. With two servers each video is looked up and shown as itself, and again after a reload.
 *   2. What a library with one server has kept is used as before, with no new request: that is every library there is today but a few.
 *   3. With a second server switched on, what was kept for the first is not believed for either: nothing says whose it was.
 *
 * No browser and no network: `fetch` and localStorage are stand-ins. Run: `npm run test:music-cache-servers`.
 */
import assert from "node:assert/strict";

const KEY = "nostalgex_music_video_enrichments_v1";
const disk = new Map();
globalThis.window = globalThis;
globalThis.localStorage = { getItem: (k) => disk.get(k) ?? null, setItem: (k, v) => disk.set(k, String(v)), removeItem: (k) => disk.delete(k) };
let asked = [];
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  const text = decodeURIComponent(u.search + u.pathname);
  asked.push(text);
  const which = /Second/.test(text) || /mb-second/.test(text) ? "Second" : "First";
  const recording = { id: `mb-${which.toLowerCase()}`, title: `${which} Song`, score: 100, "artist-credit": [{ name: `${which} Band` }], tags: [{ name: which === "First" ? "rock" : "hip hop", count: 5 }], releases: [{ date: "1987-01-01" }] };
  return { ok: true, status: 200, json: async () => (/\/recording\/mb-/.test(text) ? recording : { recordings: [recording] }) };
};
await import("./nostalgex-music-brainz.js");
const MB = globalThis.NostalgexMusicBrainz;

const video = (which, serverID) => ({ ratingKey: "50", serverID, title: `${which} Band - ${which} Song`, artist: `${which} Band`, genres: ["Music"], year: 1987, type: "movie", librarySource: "musicVideo" });
const names = (items) => MB.itemsWithDisplayMetadata(items).map((i) => `${i.artist}: ${i.title}`);
let checks = 0;
const same = (a, b, label) => { assert.deepEqual(a, b, label); checks += 1; };
assert.ok(MB.isMusicVideoItem(video("First", "a")), "the stand-in is a music video"); checks += 1;

// 1. Two servers.
const both = [video("First", "a"), video("Second", "b")];
await MB.enrichMusicVideos(both);
assert.ok(asked.some((t) => /First/.test(t)) && asked.some((t) => /Second/.test(t)), `both videos are looked up: ${asked}`); checks += 1;
same(names(both), ["First Band: First Song", "Second Band: Second Song"], "each video has its own name");
const genres = MB.itemsWithDisplayMetadata(both).map((i) => i.genres.join().toLowerCase());
assert.ok(/rock/.test(genres[0]) && !/hip hop/.test(genres[0]) && /hip hop/.test(genres[1]) && !/rock/.test(genres[1]), `and its own genres: ${genres}`); checks += 1;
asked = [];
MB.loadDiskCache();   // a reload
same(names(both), ["First Band: First Song", "Second Band: Second Song"], "after a reload too");
await MB.enrichMusicVideos(both);
same(asked, [], "nothing is asked twice");

// 2. One server, with what an earlier version kept. A saved login may not know the server's id; the entry is the same one.
const kept = { ratingKey: "50", recordingTitle: "First Song", artist: "Kept Band", musicBrainzID: "x", genres: ["Music", "Rock"], releaseYear: 1987, fetchedAt: Date.now(), hasUsefulGenres: true };
disk.set(KEY, JSON.stringify({ 50: kept }));
for (const id of ["a", "", undefined]) {
  asked = [];
  const one = [video("First", id)];
  await MB.enrichMusicVideos(one);
  same(names(one), ["Kept Band: First Song"], `one server (id ${id}): what was kept is used`);
  same(asked, [], `one server (id ${id}): and nothing is asked`);
}

// 3. A second server is switched on.
asked = [];
await MB.enrichMusicVideos(both);
same(names(both), ["First Band: First Song", "Second Band: Second Song"], "a second server: both are looked up, and named as themselves");

// 4. A second server with no music videos leaves the first one's as they are.
disk.set(KEY, JSON.stringify({ 50: kept }));
asked = [];
const quiet = [video("First", "a"), { ratingKey: "7", serverID: "b", title: "A Film", genres: ["Drama"], year: 1990, type: "movie" }];
await MB.enrichMusicVideos(quiet);
same(names(quiet)[0], "Kept Band: First Song", "a second server without music videos: what was kept is used");
same(asked, [], "and nothing is asked");

console.log(`music cache servers smoke: ${checks} checks passed`);
