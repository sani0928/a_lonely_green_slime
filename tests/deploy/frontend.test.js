import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const host = "game-develop.up.railway.app";
const production = "https://api.a-lonely-green-slime.com";

function check(environment, api) {
  const result = spawnSync(process.execPath, ["frontend/check-env.mjs"], {
    env: {
      ...process.env, RAILWAY_ENVIRONMENT_NAME: environment,
      RAILWAY_PUBLIC_DOMAIN: host, VITE_GAME_API_BASE_URL: api,
    },
  });
  assert.ifError(result.error);
  return result.status;
}

test("Railway rejects missing, mixed or unknown environments before Vite runs", () => {
  assert.equal(check("develop", `https://${host}`), 0);
  assert.equal(check("production", production), 0);
  assert.notEqual(check("develop", production), 0);
  assert.notEqual(check("develop", ""), 0);
  assert.notEqual(check("production", `https://${host}`), 0);
  assert.notEqual(check("preview", production), 0);
});

test("a preview without Vite settings never defaults to the production API", async (t) => {
  t.after(() => { delete globalThis.window; });
  for (const [hostname, expected] of [
    [host, ""], ["localhost", "http://localhost:8000"], ["a-lonely-green-slime.com", production],
  ]) {
    globalThis.window = { location: { hostname } };
    const { API_BASE_URL } = await import(`../../src/api/baseUrl.js?host=${hostname}`);
    assert.equal(API_BASE_URL, expected);
  }
});

test("event writes bootstrap the API host's CSRF token and preserve cancellation", async (t) => {
  globalThis.window = { location: { hostname: "a-lonely-green-slime.com" } };
  t.after(() => { delete globalThis.window; });
  const { resumeEventRun, getEventStatus } = await import("../../src/api/eventApi.js");
  const { signal } = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ csrf_token: "masked" }));
  await getEventStatus();
  await resumeEventRun("run-id", signal);
  const calls = fetch.mock.calls.map(call => call.arguments);
  assert.deepEqual(calls.map(([url]) => url), [
    production + "/api/events/current/", production + "/api/players/csrf/", production + "/api/events/resume/",
  ]);
  for (const [, options] of calls) assert.equal(options.credentials, "include");
  assert.equal(calls[1][1].cache, "no-store");
  assert.equal(calls[1][1].signal, signal);
  assert.equal(calls[2][1].signal, signal);
  assert.equal(calls[2][1].headers.get("X-CSRFToken"), "masked");
  fetch.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  await assert.rejects(resumeEventRun("run-id", signal), { status: 503 });
  assert.equal(fetch.mock.callCount(), 4);
});
