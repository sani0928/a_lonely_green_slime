import assert from "node:assert/strict";

const origin = process.argv[2];
async function get(path, status = 200, headers = {}) {
  const response = await fetch(new URL(path, origin), { redirect: "manual", headers });
  assert.equal(response.status, status, path);
  return response;
}

const health = await get("/health");
assert.equal(await health.text(), "ok");
assert.equal(health.headers.get("cache-control"), "no-store");

const navigation = { Accept: "text/html" };
const page = await get("/");
assert.match(page.headers.get("cache-control"), /must-revalidate/);
assert.match(page.headers.get("x-robots-tag"), /noindex/);
const html = await page.text();
assert.match(html, /<html lang="en">/);
assert.equal(await (await get("/play", 200, navigation)).text(), html);
const ko = await (await get("/ko/")).text();
assert.match(ko, /<html lang="ko">/);
assert.equal(await (await get("/ko/play", 200, navigation)).text(), ko);
assert.equal((await get("/ko?x=1", 308, navigation)).headers.get("location"), "/ko/?x=1");

const script = html.match(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/)[1];
const bundle = await get(script);
assert.match(bundle.headers.get("cache-control"), /immutable/);
assert.doesNotMatch(await bundle.text(), /api\.a-lonely-green-slime\.com|localhost:8000/);
const audio = await get("/assets/audio/play.mp3", 206, { Range: "bytes=0-9" });
assert.equal(audio.headers.get("content-type"), "audio/mpeg");
assert.match(audio.headers.get("cache-control"), /must-revalidate/);
for (const missing of ["/assets/missing.mp3", "/ko/missing.js", "/api/events/internal/finalize/"]) {
  await get(missing, 404, navigation);
}
console.log("Verified frontend routes, bundle, audio range, cache and health.");
