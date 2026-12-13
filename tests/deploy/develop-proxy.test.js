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
    if (req.url === "/auth/me/") return res.end("{}");
    if (req.url === "/auth/logout/") {
      res.setHeader("set-cookie", "sessionid=; Max-Age=0; Path=/; SameSite=Lax");
      return res.end("{}");
    }
    if (redirect) {
      const id = req.url.startsWith("/auth/google/login/") ? "pending" : "signed-in";
      res.setHeader("set-cookie", `sessionid=${id}; Path=/; Secure; HttpOnly; SameSite=Lax`);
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
  // Never bind a developer's OAuth ports. Simulate the receiving port and
  // replace only the test transport's own Host, preserving explicit bad hosts.
  const transport = `http://${address}:${port}`;
  let localPort = 5173;
  let authority = "127.0.0.1:5173";
  const origin = "http://" + authority;
  vite.httpServer.on("connection", socket => {
    Object.defineProperty(socket, "localPort", { get: () => localPort });
  });
  vite.httpServer.prependListener("request", req => {
    if (req.headers.host === `${address}:${port}`) req.headers.host = authority;
  });
  const get = (path, options) => fetch(transport + path, { redirect: "manual", ...options });
  for (const path of ["/", "/ko/"]) {
    const response = await get(path);
    assert.match(response.headers.get("content-security-policy"), /connect-src 'self'/);
    assert.match(await response.text(), /src="\/src\/main.js"/);
  }
  assert.equal((await get("/ko?x=1")).headers.get("location"), "/ko/?x=1");
  assert.equal((await get("/assets/missing.mp3")).status, 404);
  const manifest = "/assets/favicons/manifest.json";
  for (const icon of (await (await get(manifest)).json()).icons) {
    const image = await fetch(new URL(icon.src, transport + manifest));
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
      const req = request(transport + path, {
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
  for (const host of ["localhost:5174", "127.0.0.1:5174", "localhost:5175", "localhost.evil.test:5173", "127.0.0.2:5173"]) {
    assert.equal((await navigate(callback, { host })).statusCode, 403);
  }
  assert.equal((await get("/auth/me/", { headers: { origin: "http://localhost:5173" } })).status, 403);
  assert.equal((await get(login, { method: "POST", headers: { origin } })).status, 405);
  assert.equal((await get("/api/events/internal/finalize/")).status, 404);
  assert.equal((await get("/api/events/entry/", { method: "POST" })).status, 403);
  const foreign = "http://127.0.0.1:1";
  assert.equal((await get("/auth/me/", { headers: { origin: foreign } })).status, 403);
  assert.equal((await get("/api/scores/", { headers: { referer: foreign + "/" } })).status, 403);
  assert.equal((await get("/__event")).status, 404);

  function upgrade(originHeader) {
    return new Promise((resolve, reject) => {
      const req = request(transport + "/__event", {
        headers: { host: authority, connection: "Upgrade", upgrade: "websocket", origin: originHeader, cookie: "__Host-slime-dev-5173-sessionid=test" },
      }, res => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end();
    });
  }
  await assert.rejects(upgrade(foreign), { code: "ECONNRESET" });
  assert.equal(seen.length, 0);

  const response = await get("/api/events/entry/?a=1", {
    method: "POST", headers: { origin, referer: origin + "/ko/", "x-csrftoken": "masked",
      cookie: "sessionid=other; __Host-slime-dev-5174-csrftoken=other; __Host-slime-dev-5173-csrftoken=test" },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers.getSetCookie(), [
    "__Host-slime-dev-5173-csrftoken=; Path=/; Max-Age=0; Secure",
  ]);
  assert.equal(seen[0].url, "/api/events/entry/?a=1");
  assert.equal(seen[0].headers.cookie, "csrftoken=test");
  assert.equal(seen[0].headers.origin, frontend);
  assert.equal(seen[0].headers.referer, frontend + "/");
  assert.equal(seen[0].headers["x-csrftoken"], "masked");
  assert.equal((await get("/auth/redirect/")).status, 502);
  assert.equal(await upgrade(origin), 401);
  assert.equal(seen[2].url, "/");
  assert.equal(seen[2].headers.origin, frontend);
  assert.equal(seen[2].headers.cookie, undefined);

  for (const number of [5174, 5173]) {
    localPort = number;
    for (const hostname of ["localhost", "127.0.0.1"]) {
      authority = `${hostname}:${number}`;
      const expected = "http://" + authority;
      const proof = { "x-slime-local-key": "a".repeat(64) };
      const handle = value => {
        const prefix = `__Host-slime-dev-${number}-sessionid=`;
        assert.ok(value.startsWith(prefix));
        assert.match(value.slice(prefix.length), /^[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
        return value.split(";")[0];
      };
      for (const path of ["/?event_signup=1", "/ko/?event_signup=1"]) {
        redirect = google.replace(encodeURIComponent(origin), encodeURIComponent(expected));
        const initial = await get(login, { headers: {
          ...proof, "x-slime-local-oauth": "http://other.test", "x-forwarded-host": "other.test", referer: expected + "/ko/",
        } });
        assert.equal(initial.status, 200);
        assert.equal(initial.headers.get("location"), redirect);
        const cookie = handle(initial.headers.get("set-cookie"));
        assert.equal(seen.at(-1).headers["x-slime-local-oauth"], expected);
        assert.equal(seen.at(-1).headers["x-slime-local-key"], undefined);
        redirect = path;
        const back = await navigate(callback, { cookie });
        assert.equal(back.statusCode, 302);
        assert.equal(back.headers.location, path);
        assert.equal(back.headers["referrer-policy"], "no-referrer");
        assert.equal(seen.at(-1).headers.cookie, "sessionid=pending");
        assert.equal(seen.at(-1).headers["x-slime-local-oauth"], expected);
        const signedIn = handle(back.headers["set-cookie"][0]);
        assert.notEqual(signedIn, cookie);
        const headers = { cookie: signedIn, ...proof };
        for (const invalid of [{ cookie: signedIn }, { ...proof, cookie },
          { cookie: signedIn, "x-slime-local-key": "b".repeat(64) }]) {
          await get("/auth/me/", { headers: invalid });
          assert.equal(seen.at(-1).headers.cookie, undefined);
        }
        await get("/auth/me/", { headers });
        assert.equal(seen.at(-1).headers.cookie, "sessionid=signed-in");
        assert.equal(seen.at(-1).headers["x-slime-local-key"], undefined);
        const other = number === 5173 ? 5174 : 5173;
        localPort = other;
        authority = `${hostname}:${other}`;
        await get("/auth/me/", { headers: { ...proof, cookie: signedIn.replace(number, other) } });
        assert.equal(seen.at(-1).headers.cookie, undefined);
        localPort = number;
        authority = `${hostname}:${number}`;
        const logout = await get("/auth/logout/", { method: "POST", headers: { ...headers, origin: expected } });
        assert.match(logout.headers.get("set-cookie"), /Max-Age=0.*Secure/);
        await get("/auth/me/", { headers });
        assert.equal(seen.at(-1).headers.cookie, undefined);
      }
    }
  }
  for (const [path, target] of [
    [login, google + "&redirect_uri=https://example.org/"], [login, google.replace("5173", "5174")],
    [login, google.replace("127.0.0.1", "localhost")],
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
