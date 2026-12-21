// Exercise the installed PWA worker and Cache Storage in a real browser.
import assert from "node:assert/strict";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createHttpServer } from "../packages/hub/dist/http.js";

const cacheName = "agent-remote-shell-v2";
const stableAsset = "/assets/cache-test-12345678.js";
const staleChunk = "/assets/removed-12345678.js";
const privatePaths = ["/api/test", "/push/test", "/manifest.webmanifest?token=test-token"];
const server = createHttpServer({
  root: fileURLToPath(new URL("../packages/client/dist", import.meta.url)),
  log() {},
  routes: [(req, res, url) => {
    if (url.pathname === "/cache-test") res.writeHead(200, { "content-type": "text/html" }).end("<title>Worker test</title>");
    else if (url.pathname === "/changes-to-private") res.writeHead(200, { "cache-control": "private, no-store" }).end("private");
    else if (["/api/test", "/push/test"].includes(url.pathname)) res.writeHead(200).end("network");
    else return false;
    return true;
  }],
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(base + "/cache-test");
  await page.evaluate(async ({ cacheName, stableAsset, staleChunk, privatePaths }) => {
    const cache = await caches.open(cacheName);
    for (const path of privatePaths) await cache.put(path, new Response("legacy private entry"));
    await cache.put(stableAsset, new Response("legitimate cached asset", { headers: { "content-type": "text/javascript" } }));
    await cache.put(staleChunk, new Response("<html>", { headers: { "content-type": "text/html; charset=utf-8" } }));
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  }, { cacheName, stableAsset, staleChunk, privatePaths });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const cached = async path => page.evaluate(async ([name, path]) => !!await (await caches.open(name)).match(path), [cacheName, path]);
  const read = async path => page.evaluate(async path => {
    const res = await fetch(path);
    return [res.status, await res.text()];
  }, path);

  for (const path of privatePaths) {
    assert.equal(await cached(path), false, "activation removes legacy private entries");
    assert.equal((await read(path))[0], 200, "network requests still reach the hub");
  }
  assert.equal(await cached(staleChunk), false, "activation removes old HTML cached as JavaScript");
  assert.equal((await read(staleChunk))[0], 404);
  assert.equal(await cached(stableAsset), true, "activation preserves legitimate cached JavaScript");
  await page.evaluate(async name => (await caches.open(name)).put("/changes-to-private", new Response("old public copy")), cacheName);
  assert.deepEqual(await read("/changes-to-private"), [200, "private"]);
  await page.waitForFunction(async name => !await (await caches.open(name)).match("/changes-to-private"), cacheName);
  for (const path of privatePaths) assert.equal(await cached(path), false, "private requests never repopulate Cache Storage");

  await context.setOffline(true);
  assert.deepEqual(await read(stableAsset), [200, "legitimate cached asset"]);
  for (const path of privatePaths) await assert.rejects(() => read(path), /Failed to fetch/);
  const response = await page.goto(base + "/previously-unvisited/deep-link", { waitUntil: "commit" });
  assert.equal(response.status(), 200);
  assert.match(await response.text(), /<div id="app">/, "offline navigation still receives the installed shell");
  assert.deepEqual(errors, []);
  console.log("PASS worker cache migration, API and manifest exclusions, no-store handling, and offline shell/assets");
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
