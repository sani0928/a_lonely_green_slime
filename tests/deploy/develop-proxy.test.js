import assert from "node:assert/strict";
import { createServer as httpServer, request } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createServer } from "vite";
import { developConfig, frontend } from "../../scripts/develop-proxy.mjs";

// Use a loopback upstream in CI. No Railway access or real credentials.
test("local Vite confines API, login and WebSocket traffic to develop", async t => {
  const seen = [];
  const local = "http://127.0.0.1:5173/auth/google/callback/";
  const google = "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=" + encodeURIComponent(local);
  let redirect;
  const upstream = httpServer((req, res) => {
    seen.push(req);
    if (redirect) {
      res.setHeader("set-cookie", "sessionid=login; Path=/; Secure; HttpOnly; SameSite=Lax");
      return res.writeHead(302, { location: redirect }).end();
    }
    if (req.url === "/auth/redirect/") {
      return res.writeHead(302, { location: "https://example.org/" }).end();
    }
    res.setHeader("set-cookie", [
      "sessionid=test; Path=/; Secure; HttpOnly; SameSite=Lax",
      "csrftoken=; Path=/; Max-Age=0",
    ]);
    res.end("{}");
  });
  upstream.on("upgrade", (req, socket) => {
    seen.push(req);
    socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => upstream.close());

  const proxy = {};
  for (const [path, options] of Object.entries(developConfig.server.proxy)) {
    assert.equal(options.target, options.ws ? "wss://nodejs-develop-231c841b.up.railway.app" : frontend);
    proxy[path] = { ...options, target: `http://127.0.0.1:${upstream.address().port}` };
  }
  assert.equal(developConfig.server.port, 5173);
  assert.equal(developConfig.server.strictPort, true);
  const vite = await createServer({
    ...developConfig, optimizeDeps: { noDiscovery: true },
    server: { ...developConfig.server, port: 52431, strictPort: false, proxy, watch: null },
  });
  t.after(() => vite.close());
  await vite.listen();
  const { address, port } = vite.httpServer.address();
  assert.equal(address, "127.0.0.1");
  const origin = `http://${address}:${port}`;
  const get = (path, options) => fetch(origin + path, { redirect: "manual", ...options });
  for (const path of ["/", "/ko/"]) {
    const response = await get(path);
    assert.match(response.headers.get("content-security-policy"), /connect-src 'self'/);
    assert.match(await response.text(), /src="\/src\/main.js"/);
  }
  assert.equal((await get("/ko?x=1")).headers.get("location"), "/ko/?x=1");
  assert.equal((await get("/assets/missing.mp3")).status, 404);
  const manifest = "/assets/favicons/manifest.json";
  for (const icon of (await (await get(manifest)).json()).icons) {
    const image = await fetch(new URL(icon.src, origin + manifest));
    assert.equal(image.headers.get("content-type"), "image/png");
    await image.arrayBuffer();
  }
  assert.match(await (await get("/src/api/baseUrl.js")).text(), /"VITE_GAME_API_BASE_URL": window.location.origin/);
  assert.match(await (await get("/src/scenes/EventGameScene.js")).text(), /"DEV_EVENT_WS_URL": "ws:\/\/" \+ window.location.host/);

  const login = "/auth/google/login/?next=%2Fko%2F%3Fevent_signup%3D1";
  const callback = "/auth/google/callback/?code=test&state=test";
  // node:fetch always sets Sec-Fetch-Mode to cors. Use node:http for navigations.
  function navigate(path, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request(origin + path, {
        headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document",
          "sec-fetch-site": "cross-site", referer: "https://accounts.google.com/", ...headers },
      }, res => { res.resume(); resolve(res); });
      req.on("error", reject);
      req.end();
    });
  }
  assert.equal((await navigate(login)).statusCode, 403);
  assert.equal((await navigate("/auth/me/")).statusCode, 403);
  assert.equal((await navigate(callback, { referer: "https://example.org/" })).statusCode, 403);
  assert.equal((await navigate(callback, { "sec-fetch-dest": "iframe" })).statusCode, 403);
  assert.equal((await navigate(callback, { origin: "https://example.org" })).statusCode, 403);
  assert.equal((await get(login, { method: "POST", headers: { origin } })).status, 405);
  assert.equal((await get("/api/events/internal/finalize/")).status, 404);
  assert.equal((await get("/api/events/entry/", { method: "POST" })).status, 403);
  const foreign = "http://127.0.0.1:1";
  assert.equal((await get("/auth/me/", { headers: { origin: foreign } })).status, 403);
  assert.equal((await get("/api/scores/", { headers: { referer: foreign + "/" } })).status, 403);
  assert.equal((await get("/__event")).status, 404);

  function upgrade(originHeader) {
    return new Promise((resolve, reject) => {
      const req = request(origin + "/__event", {
        headers: { connection: "Upgrade", upgrade: "websocket", origin: originHeader, cookie: "__Host-slime-dev-sessionid=test" },
      }, res => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end();
    });
  }
  await assert.rejects(upgrade(foreign), { code: "ECONNRESET" });
  assert.equal(seen.length, 0);

  const response = await get("/api/events/entry/?a=1", {
    method: "POST", headers: { origin, referer: origin + "/ko/", "x-csrftoken": "masked",
      cookie: "sessionid=other; __Host-slime-dev-sessionid=test" },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers.getSetCookie(), [
    "__Host-slime-dev-sessionid=test; Path=/; Secure; HttpOnly; SameSite=Lax",
    "__Host-slime-dev-csrftoken=; Path=/; Max-Age=0; Secure",
  ]);
  assert.equal(seen[0].url, "/api/events/entry/?a=1");
  assert.equal(seen[0].headers.cookie, "sessionid=test");
  assert.equal(seen[0].headers.origin, frontend);
  assert.equal(seen[0].headers.referer, frontend + "/");
  assert.equal(seen[0].headers["x-csrftoken"], "masked");
  assert.equal((await get("/auth/redirect/")).status, 502);
  assert.equal(await upgrade(origin), 401);
  assert.equal(seen[2].url, "/");
  assert.equal(seen[2].headers.origin, frontend);
  assert.equal(seen[2].headers.cookie, undefined);

  redirect = google;
  const initial = await get(login);
  assert.equal(initial.headers.get("location"), google);
  assert.match(initial.headers.get("set-cookie"), /^__Host-slime-dev-sessionid=login; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
  assert.equal(seen.at(-1).headers["x-slime-local-oauth"], "1");
  for (const path of ["/?event_signup=1", "/ko/?event_signup=1"]) {
    redirect = path;
    const back = await navigate(callback, { cookie: "__Host-slime-dev-sessionid=login" });
    assert.equal(back.statusCode, 302);
    assert.equal(back.headers.location, path);
    assert.equal(back.headers["referrer-policy"], "no-referrer");
    assert.equal(seen.at(-1).headers.cookie, "sessionid=login");
    assert.equal(seen.at(-1).headers["x-slime-local-oauth"], "1");
  }
  for (const [path, target] of [
    [login, google + "&redirect_uri=https://example.org/"], [login, google.replace("5173", "5174")],
    [login, google.replace("accounts.google.com", "accounts.google.com.example.org")],
    [callback, "//example.org/"], [callback, "/?event_signup=1&sessionid=unsafe"], [callback, google],
  ]) {
    redirect = target;
    const blocked = await get(path);
    assert.equal(blocked.status, 502);
    assert.equal(blocked.headers.get("location"), null);
    assert.equal(blocked.headers.get("set-cookie"), null);
  }
});
