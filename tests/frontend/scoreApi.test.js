import assert from "node:assert/strict";
import test from "node:test";
import { createManualTimers, installMemoryLocalStorage } from "./fakes.js";

globalThis.Phaser = { Scene: class {} };
globalThis.window = { location: { hostname: "game.test" } };
installMemoryLocalStorage();
const { createRankingClient, playerLabel, ranking, scoreRunBody } = await import("../../src/api/scoreApi.js");
const { default: GameScene } = await import("../../src/scenes/GameScene.js");
const { default: EventGameScene } = await import("../../src/scenes/EventGameScene.js");
const { scoreErrorKey, setupOverlayCallbacks } = await import("../../src/ui/overlayUi.js");
const { showNicknameOverlay } = await import("../../src/ui/nicknameOverlay.js");
const { getGoogleSession, getEventStatus, acceptEventConsent } = await import("../../src/api/eventApi.js");

const csrf = "/api/players/csrf/";
const me = "/api/players/me/";
const create = "/api/players/";
const runs = "/api/scores/runs/";
const submit = runs + "first/submit/";
const player = { display_name: "Player", public_tag: "SLIME1", player_id: "one" };
const issued = { run_id: "first" };
const enabled = { csrf_token: "masked", scores_new_path_enabled: true };
const disabled = { csrf_token: "masked", scores_new_path_enabled: false };
const accepted = { ...player, status: "created", run_status: "accepted" };
const result = {
  score: 120, baseScore: 120, playSeconds: 32.25, isClear: false, nickname: "Slime",
  playlog: {
    started_at: "2026-01-31T12:00:00.000Z", contact_hits: 10, projectile_hits: 5,
    shooter_contact_hits: 2, shooter_projectile_hits: 1, kills_total: 456, snapshots: [],
  },
};
const failure = (status, code) => Response.json({ code }, { status });
const tick = () => new Promise(setImmediate);

function api(t, replies) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    calls.push({ path, ...options });
    const next = replies.shift();
    if (next instanceof Error) throw next;
    if (next instanceof Response || next instanceof Promise) return next;
    return Response.json(next);
  });
  return calls;
}

test("only known 401s issue credentials, under the cross-tab lock", async t => {
  let locked = false;
  const seen = [];
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    async request(name, options, callback) {
      seen.push(name);
      locked = true;
      try { return await callback(); } finally { locked = false; }
    },
  } });
  t.after(() => { delete navigator.locks; });
  for (const code of ["credential_missing", "credential_expired", "credential_invalid"]) {
    const client = createRankingClient();
    const calls = [];
    t.mock.method(globalThis, "fetch", async (path, options) => {
      calls.push({ path, ...options, locked });
      if (path === me) return failure(401, code);
      return Response.json(path === csrf ? enabled : player);
    });
    const prepared = client.prepare();
    assert.equal(prepared, client.prepare());
    assert.deepEqual((await prepared).player, player);
    assert.deepEqual(calls.map(c => c.path), [csrf, me, create]);
    assert.ok(calls.every(c => c.locked && c.credentials === "include"));
    assert.equal(calls[2].headers["X-CSRFToken"], "masked");
  }
  assert.deepEqual(seen, Array(3).fill("als-player-init"));
});

test("disabled server retains both legacy endpoints without player writes", async t => {
  const client = createRankingClient();
  const calls = api(t, [{ ...enabled, scores_new_path_enabled: false }, {}, { nickname: "Slime" }]);
  await client.submit(client.start(), result);
  assert.deepEqual(calls.map(c => c.path), [csrf, "/api/playlogs/", "/api/scores/"]);
  assert.equal(JSON.parse(calls[1].body).final_score, 120);
  assert.equal(JSON.parse(calls[2].body).nickname, "Slime");
});

test("the first game recovers after a one-off boot failure", async t => {
  const client = createRankingClient();
  const calls = api(t, [new TypeError("offline"), enabled, player, issued, accepted]);
  assert.equal((await client.prepare()).mode, "unavailable");
  const first = await client.start();
  assert.equal(first.mode, "player");
  await client.submit(first, result);
  assert.deepEqual(calls.map(c => c.path), [csrf, csrf, me, runs, submit]);
});

test("a token-only pre-flag server keeps its legacy contract", async t => {
  const client = createRankingClient();
  const tokenOnly = { csrf_token: "older" };
  const calls = api(t, [tokenOnly, tokenOnly, {}, { nickname: "Slime" }]);
  await client.prepare();
  await client.submit(client.start(), result);
  assert.deepEqual(calls.map(c => c.path), [csrf, csrf, "/api/playlogs/", "/api/scores/"]);
});

test("off to on while in the menu never sends the first score or log to legacy", async t => {
  const client = createRankingClient();
  const calls = api(t, [disabled, enabled, player, issued, accepted]);
  assert.equal((await client.prepare()).mode, "legacy");
  await client.submit(client.start(), result);
  assert.deepEqual(calls.map(c => c.path), [csrf, csrf, me, runs, submit]);
});

test("on to off before play selects legacy for that round even if the next lookup is on", async t => {
  const client = createRankingClient();
  const calls = api(t, [enabled, player, disabled, enabled, player, {}, { nickname: "Slime" }]);
  assert.equal((await client.prepare()).mode, "player");
  const first = await client.start();
  assert.equal(first.mode, "legacy");
  assert.equal((await client.prepare()).mode, "player");
  await client.submit(first, result);
  assert.deepEqual(calls.map(c => c.path), [csrf, me, csrf, csrf, me, "/api/playlogs/", "/api/scores/"]);
});

test("a newer lookup cannot change an issued run's endpoint, token or retry body", async t => {
  const client = createRankingClient();
  const calls = api(t, [enabled, player, issued, { ...disabled, csrf_token: "later" },
    new TypeError("response lost"), accepted]);
  const first = await client.start();
  assert.equal((await client.prepare()).mode, "legacy");
  await client.submit(first, result);
  assert.deepEqual(calls.map(c => c.path), [csrf, me, runs, csrf, submit, submit]);
  assert.equal(calls[4].body, calls[5].body);
  assert.equal(calls[5].headers["X-CSRFToken"], "masked");
});

test("failed first-game rechecks cannot reuse legacy or an old Player", async t => {
  const replies = [];
  const calls = api(t, replies);
  for (const [index, failureReplies] of [
    [new TypeError("offline")], [failure(503, "unavailable")], [{ csrf_token: "missing-flag" }],
    [{ ...enabled, scores_new_path_enabled: "false" }], [enabled, failure(403, "player_banned")],
    [enabled, failure(429, "throttled")], [enabled, {}],
  ].entries()) {
    const client = createRankingClient();
    const boot = index % 2 ? [enabled, player] : [disabled];
    replies.push(...boot, ...failureReplies);
    assert.equal((await client.prepare()).mode, index % 2 ? "player" : "legacy");
    await assert.rejects(client.submit(client.start(), result), { unrecorded: true });
    assert.ok(calls.splice(0).every(c => [csrf, me].includes(c.path)));
  }
});

test("first game rereads the active cookie and replaces an expired credential once", async t => {
  const client = createRankingClient();
  const other = { player_id: "two", display_name: "Other", public_tag: "OTHER2" };
  const calls = api(t, [enabled, player, enabled, failure(401, "credential_expired"), other, issued]);
  assert.deepEqual((await client.prepare()).player, player);
  const first = await client.start();
  assert.deepEqual(first.player, other);
  assert.deepEqual(calls.map(c => c.path), [csrf, me, csrf, me, create, runs]);
});

test("an in-flight boot issuance finishes before the fresh game lookup, without a duplicate POST", async t => {
  const client = createRankingClient();
  const created = Promise.withResolvers();
  const current = { ...player, display_name: "Renamed" };
  const calls = api(t, [enabled, failure(401, "credential_missing"), created.promise,
    enabled, current, issued]);
  const boot = client.prepare();
  await tick();
  assert.equal(client.prepare(), boot);
  const game = client.start();
  await tick();
  assert.deepEqual(calls.map(c => c.path), [csrf, me, create]);
  created.resolve(Response.json(player));
  assert.deepEqual((await boot).player, player);
  assert.deepEqual((await game).player, current);
  assert.deepEqual(calls.map(c => c.path), [csrf, me, create, csrf, me, runs]);
});

test("two tabs entering together issue only one credential and distinct runs", async t => {
  let queue = Promise.resolve();
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request(name, options, callback) {
      assert.equal(name, "als-player-init");
      queue = queue.then(callback);
      return queue;
    },
  } });
  t.after(() => { delete navigator.locks; });
  let issuances = 0;
  let games = 0;
  t.mock.method(globalThis, "fetch", async path => {
    if (path === csrf) return Response.json(enabled);
    if (path === me) return issuances ? Response.json(player) : failure(401, "credential_missing");
    if (path === create) {
      await tick();
      issuances++;
      return Response.json(player);
    }
    assert.equal(path, runs);
    return Response.json({ run_id: String(++games) });
  });
  const [one, two] = await Promise.all([createRankingClient().start(), createRankingClient().start()]);
  assert.equal(issuances, 1);
  assert.deepEqual(one.player, two.player);
  assert.notEqual(one.run.run_id, two.run.run_id);
});

test("a late off response from boot cannot decide a game already waiting to start", async t => {
  const client = createRankingClient();
  const old = Promise.withResolvers();
  const calls = api(t, [old.promise, enabled, player, issued]);
  const boot = client.prepare();
  const first = client.start();
  old.resolve(Response.json(disabled));
  assert.equal((await boot).mode, "legacy");
  assert.equal((await first).mode, "player");
  assert.deepEqual(calls.map(c => c.path), [csrf, csrf, me, runs]);
});

test("preview, ban, throttle, server and connectivity failures never write legacy or reissue", async t => {
  const replies = [];
  const calls = api(t, replies);
  const preview = createRankingClient();
  window.location.hostname = "branch.vercel.app";
  const disabled = await preview.start();
  window.location.hostname = "game.test";
  await assert.rejects(preview.submit(disabled, result));
  assert.equal(calls.length, 0);
  for (const error of [failure(401, "other"), failure(403, "player_banned"), failure(429, "throttled"),
    failure(503, "unavailable"), new TypeError("offline")]) {
    const client = createRankingClient();
    replies.push(enabled, error);
    await assert.rejects(client.submit(client.start(), result));
    assert.deepEqual(calls.splice(0).map(c => c.path), [csrf, me]);
  }
});

test("run issuance failure lets play continue without any submission", async t => {
  const client = createRankingClient();
  const calls = api(t, [enabled, player, failure(401, "credential_invalid")]);
  const round = await client.start();
  assert.equal(round.mode, "unavailable");
  await assert.rejects(client.submit(round, result));
  assert.deepEqual(calls.map(c => c.path), [csrf, me, runs]);
});

test("an in-game credential failure or expiry is terminal and explained", async t => {
  const replies = [];
  const calls = api(t, replies);
  for (const [status, code, key] of [
    [401, "credential_expired", "credentialLost"], [410, "run_expired", "runExpired"],
    [429, "throttled", "scoreThrottled"], [422, "clear_mismatch", "scoreRejected"],
  ]) {
    const data = status === 410 || status === 422 ? { code, run_status: "rejected" } : { code };
    replies.push(enabled, player, issued, Response.json(data, { status }));
    const client = createRankingClient();
    await assert.rejects(client.submit(client.start(), result), e => scoreErrorKey(e) === "overlay." + key);
    assert.deepEqual(calls.splice(0).map(c => c.path), [csrf, me, runs, submit]);
  }
});

test("one lost response and CSRF rotation retry the exact same run body", async t => {
  const client = createRankingClient();
  const calls = api(t, [enabled, player, issued, new TypeError("connection reset"),
    failure(403, "csrf_failed"), { ...enabled, csrf_token: "fresh" }, accepted]);
  assert.deepEqual(await client.submit(client.start(), result), accepted);
  assert.deepEqual(calls.map(c => c.path), [csrf, me, runs, submit, submit, csrf, submit]);
  const submissions = calls.filter(c => c.path === submit);
  assert.equal(new Set(submissions.map(c => c.body)).size, 1);
  assert.deepEqual(submissions.map(c => c.headers["X-CSRFToken"]), ["masked", "masked", "fresh"]);
  assert.deepEqual(JSON.parse(submissions[0].body).playlog, result.playlog);
  assert.ok(calls.every(c => c.credentials === "include"));
});

test("CSRF refresh is bounded and offline attempts are never persisted", async t => {
  const replies = [enabled, player, issued, failure(403, "csrf_failed"), enabled, failure(403, "csrf_failed")];
  const calls = api(t, replies);
  const client = createRankingClient();
  await assert.rejects(client.submit(client.start(), result), { code: "csrf_failed" });
  assert.deepEqual(calls.splice(0).map(c => c.path), [csrf, me, runs, submit, csrf, submit]);
  const stored = t.mock.method(localStorage, "setItem");
  replies.push(enabled, player, issued, new TypeError("offline"), new TypeError("offline"));
  await assert.rejects(client.submit(client.start(), result), e => scoreErrorKey(e) === "overlay.scoreOffline");
  assert.deepEqual(calls.map(c => c.path), [csrf, me, runs, submit, submit]);
  assert.equal(stored.mock.callCount(), 0);
});

test("121 minutes retain the first 120 snapshots and full elapsed time, kills and clear score", () => {
  const snapshots = Array.from({ length: 121 }, (_, i) => ({ t_sec: 60 * (i + 1), kills: i }));
  const body = JSON.parse(scoreRunBody("first", {
    ...result, playSeconds: 7260.25, score: 1235, baseScore: 823, isClear: true,
    playlog: { ...result.playlog, snapshots },
  }));
  assert.deepEqual(body.playlog.snapshots, snapshots.slice(0, 120));
  assert.equal(body.playlog.kills_total, 456);
  assert.deepEqual([body.play_seconds, body.score, body.base_score, body.is_clear], [7260.25, 1235, 823, true]);
});

test("the entire serialized UTF-8 body is allowed up to and including 65536 bytes", () => {
  for (const bytes of [65535, 65536, 65537]) {
    const snapshot = { t_sec: 60, kills: 1, badges: [""] };
    const data = { ...result, playSeconds: 60, playlog: { ...result.playlog, snapshots: [snapshot] } };
    const remaining = bytes - Buffer.byteLength(scoreRunBody("first", data));
    snapshot.badges[0] = "한".repeat(Math.floor(remaining / 3)) + "a".repeat(remaining % 3);
    const body = scoreRunBody("first", data);
    if (bytes <= 65536) assert.equal(Buffer.byteLength(body), bytes);
    else assert.ok(Buffer.byteLength(body) < 65536);
    assert.deepEqual(JSON.parse(body).playlog.snapshots, bytes <= 65536 ? [snapshot] : [{ t_sec: 60, kills: 1 }]);
  }
});

test("event scenes never issue or submit ordinary runs, including legacy logs", t => {
  const calls = api(t, []);
  const event = new EventGameScene();
  event.serverControlled = true;
  event.beginRanking();
  event.endGame();
  assert.equal(event.scoreRound, undefined);
  assert.equal(calls.length, 0);
});

test("Google and event sessions stay separate when signup rotates the ranking CSRF cookie", async t => {
  const client = createRankingClient();
  const account = { authenticated: true, nickname: "EventOnly" };
  const calls = api(t, [enabled, player, account, { ...account, authoritative_ready: false },
    { ...enabled, csrf_token: "event" }, {}, enabled, player, failure(403, "csrf_failed"),
    { ...enabled, csrf_token: "regular" }, issued, accepted]);
  const profile = await client.prepare();
  assert.deepEqual(await getGoogleSession(), account);
  assert.equal((await getEventStatus()).authoritative_ready, false);
  await acceptEventConsent();
  assert.equal(calls[5].headers.get("X-CSRFToken"), "event");
  assert.equal(profile.player.display_name, "Player");
  await client.submit(client.start(), result);
  assert.equal(calls[10].headers["X-CSRFToken"], "regular");
  assert.equal(calls[11].headers["X-CSRFToken"], "regular");
  assert.equal(calls[11].body.includes("EventOnly"), false);
  assert.deepEqual(calls.map(c => c.path), [csrf, me, "/auth/me/", "/api/events/current/",
    csrf, "/api/events/consent/", csrf, me, runs, csrf, runs, submit]);
});

test("ending an ordinary game twice while issuance is pending sends one combined clear", async t => {
  const issuance = Promise.withResolvers();
  const calls = api(t, [enabled, player, issuance.promise, accepted]);
  const scene = Object.assign(new GameScene(), {
    events: { once() {} }, elapsedTime: 900, killCount: 456, score: 823,
    playLogStats: { contactHits: 10, projectileHits: 5, shooterContactHits: 2, shooterProjectileHits: 1 },
    playLogStartedAt: result.playlog.started_at,
    playLogSnapshots: Array.from({ length: 15 }, (_, i) => ({ t_sec: 60 * (i + 1), kills: i })),
  });
  let submission;
  window.showGameOverOverlay = (summary, pending) => { submission = pending; };
  t.after(() => { delete window.showGameOverOverlay; });
  scene.beginRanking();
  scene.endGame(true);
  scene.endGame(true);
  issuance.resolve(Response.json(issued));
  await submission;
  assert.deepEqual(calls.map(c => c.path), [csrf, me, runs, submit]);
  const body = JSON.parse(calls.at(-1).body);
  assert.deepEqual([body.score, body.base_score, body.is_clear, body.play_seconds], [1235, 823, true, 900]);
  assert.deepEqual(body.playlog, { ...result.playlog, snapshots: scene.playLogSnapshots });
});

function fakeDocument(t) {
  const elements = {};
  for (const id of ["overlay", "overlay-score-text", "overlay-nickname-value", "status-text", "restart-btn", "leaderboard-list",
    "nickname-overlay", "nickname-overlay-confirm", "nickname-overlay-input", "nickname-overlay-description",
    "nickname-overlay-error"]) {
    elements[id] = Object.assign(new EventTarget(), {
      querySelector() { return null; }, classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {}, focus() {}, select() {}, textContent: "", style: {},
    });
  }
  globalThis.document = Object.assign(new EventTarget(), {
    getElementById: id => elements[id], querySelector: () => null, querySelectorAll: () => [],
  });
  t.after(() => { delete globalThis.document; });
  return elements;
}

test("a nickname edited against an old profile cannot overwrite the replacement Player", async t => {
  const els = fakeDocument(t);
  const replacement = { player_id: "two", display_name: "Other", public_tag: "OTHER2" };
  const calls = api(t, [enabled, player, enabled, replacement, enabled, replacement, issued]);
  const games = [];
  showNicknameOverlay({ scene: {}, startGameWithMenuFade: data => games.push(data.scoreRound) });
  await tick();
  const confirm = els["nickname-overlay-confirm"].onclick;
  els["nickname-overlay-input"].value = "Old edit";
  await Promise.all([confirm(), confirm()]);
  assert.equal(games.length, 0);
  assert.equal(els["nickname-overlay-input"].value, replacement.display_name);
  assert.equal(els["nickname-overlay-error"].textContent, "overlay.profileChanged");
  await confirm();
  assert.deepEqual(games[0].player, replacement);
  assert.deepEqual(calls.map(c => c.path), [csrf, me, csrf, me, csrf, me, runs]);
});

for (const stage of ["before unchanged confirmation", "after PATCH", "PATCH retry", "run retry"]) {
  test(`cookie swap ${stage} requires a fresh confirmation before starting`, async t => {
    const els = fakeDocument(t);
    const replacement = { player_id: "two", display_name: "Other", public_tag: "OTHER2" };
    const retry = [failure(403, "csrf_failed"), { ...enabled, csrf_token: "rotated" },
      failure(409, "player_changed")];
    const rename = stage === "after PATCH" || stage === "PATCH retry";
    const replies = [enabled, player];
    if (stage === "after PATCH") replies.push(enabled, player, { ...player, display_name: "Edited" });
    if (stage.endsWith("retry")) replies.push(enabled, player, ...retry);
    const calls = api(t, [...replies, enabled, replacement, enabled, replacement, issued]);
    const games = [];
    showNicknameOverlay({ scene: {}, startGameWithMenuFade: data => games.push(data.scoreRound) });
    await tick();
    const confirm = els["nickname-overlay-confirm"].onclick;
    if (rename) els["nickname-overlay-input"].value = "Edited";
    await Promise.all([confirm(), confirm()]);
    assert.equal(games.length, 0);
    assert.equal(els["nickname-overlay-input"].value, replacement.display_name);
    assert.equal(els["nickname-overlay-error"].textContent, "overlay.profileChanged");
    const writes = calls.filter(c => ["PATCH", "POST"].includes(c.method));
    assert.deepEqual(writes.map(c => c.path), {
      "before unchanged confirmation": [], "after PATCH": [me],
      "PATCH retry": [me, me], "run retry": [runs, runs],
    }[stage]);
    for (const write of writes) assert.equal(JSON.parse(write.body).expected_player_id, player.player_id);
    if (stage.endsWith("retry")) {
      assert.equal(writes[0].body, writes[1].body);
      assert.equal(writes[1].headers["X-CSRFToken"], "rotated");
    }
    await confirm();
    assert.equal(games.length, 1);
    assert.deepEqual(games[0].player, replacement);
    assert.deepEqual(games[0].run, issued);
    assert.equal(calls.at(-1).path, runs);
    assert.deepEqual(JSON.parse(calls.at(-1).body), { expected_player_id: replacement.player_id });
  });
}

test("menu PATCH shows the fixed tag and restart gets a fresh run despite late first receipt", async t => {
  const timers = createManualTimers();
  t.mock.method(globalThis, "setTimeout", timers.setTimeout);
  const frames = [];
  globalThis.requestAnimationFrame = callback => frames.push(callback);
  t.after(() => { delete globalThis.requestAnimationFrame; });
  const els = fakeDocument(t);
  const late = Promise.withResolvers();
  const updated = { ...player, display_name: "초록" };
  const calls = api(t, [enabled, player, enabled, player, updated, enabled, updated, issued, late.promise, enabled, updated,
    { run_id: "second" }, { ...updated, run_status: "flagged" }, []]);
  const scene = Object.assign(new GameScene(), { events: { once() {} } });
  let sceneData;
  setupOverlayCallbacks({ scene: { stop() {}, start: () => scene.beginRanking(sceneData) } });
  showNicknameOverlay({ scene: {}, startGameWithMenuFade: data => {
    sceneData = data;
    scene.beginRanking(data);
  } });
  await tick();
  assert.equal(els["nickname-overlay-input"].value, "Player");
  assert.equal(playerLabel(player), "Player #SLIME1");
  els["nickname-overlay-input"].value = "초록";
  await els["nickname-overlay-confirm"].onclick();
  const patch = calls.find(c => c.method === "PATCH");
  assert.equal(patch.headers["X-CSRFToken"], "masked");
  assert.deepEqual(JSON.parse(patch.body), { display_name: "초록", expected_player_id: player.player_id });
  const clear = { ...result, isClear: true, baseScore: 100, score: 150 };
  const first = window.showGameOverOverlay(clear, ranking.submit(scene.scoreRound, clear));
  await tick();
  timers.advance(600);
  frames.shift()(performance.now() + 450);
  assert.ok(Number(els["overlay-score-text"].textContent) > 100);
  els["restart-btn"].dispatchEvent(new Event("click"));
  await window.showGameOverOverlay(result, ranking.submit(scene.scoreRound, result));
  frames.shift()(performance.now() + 1000);
  assert.equal(els["overlay-score-text"].textContent, "120");
  late.resolve(Response.json(accepted));
  await first;
  assert.equal(els["overlay-nickname-value"].textContent, "초록 #SLIME1");
  assert.equal(els["status-text"].textContent, "overlay.scoreFlagged");
  assert.deepEqual(calls.map(c => c.path.split("?")[0]),
    [csrf, me, csrf, me, me, csrf, me, runs, submit, csrf, me, runs, runs + "second/submit/", "/api/scores/"]);
});
