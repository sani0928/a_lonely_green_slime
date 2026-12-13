import test from "node:test";
import assert from "node:assert/strict";
import { mountMenuSession } from "../../src/ui/menuSession.js";
import { createManualTimers } from "./fakes.js";

function setup(t) {
  const badge = { setAttribute() {}, remove() { this.removed = true; } };
  const menu = { append(node) { node.parent = "menu"; } };
  const title = { after(node) { node.parent = "event"; } };
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), {
    getElementById: () => menu,
    createElement: () => badge,
  });
  const calls = [];
  const load = (source) => (signal) => new Promise((resolve, reject) => {
    calls.push({ source, signal, resolve, reject });
  });
  const session = mountMenuSession(load("account"), load("event"));
  t.after(() => {
    session.dispose();
    delete globalThis.window;
    delete globalThis.document;
  });
  return { session, badge, calls, title };
}

test("only confirmed Google sessions show a static label", async (t) => {
  const { session, badge, calls } = setup(t);
  const label = badge.textContent;
  for (const [status, visible] of [
    [{ authenticated: false, nickname: "Player" }, false],
    [{ authenticated: true, nickname: "W".repeat(32), email: "private@example.invalid" }, true],
    [{ authenticated: true, signup_required: true }, false],
    [{ authenticated: "true" }, false],
    [{ authenticated: true, session_remaining_ms: 0 }, false],
  ]) {
    const pending = session.refresh();
    assert.equal(badge.hidden, true);
    calls.at(-1).resolve(status);
    await pending;
    assert.equal(badge.hidden, !visible);
    assert.equal(badge.textContent, label);
  }
});

test("OAuth return uses event status only, then one check on tab return", async (t) => {
  const { session, badge, calls, title } = setup(t);
  let last;
  session.openEvent(title, status => { last = status; });
  assert.deepEqual(calls.map(c => c.source), ["event"]);
  calls[0].resolve({ authenticated: true });
  await new Promise(setImmediate);
  assert.equal(last.authenticated, true);
  assert.equal(badge.parent, "event");
  session.closeEvent();
  assert.equal(badge.parent, "menu");
  assert.equal(badge.hidden, false);
  window.dispatchEvent(new Event("blur"));
  document.hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(badge.hidden, true);
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  assert.deepEqual(calls.map(c => c.source), ["event", "account"]);
  calls[1].reject(new Error("offline"));
  await new Promise(setImmediate);
  assert.equal(badge.hidden, true);
});

test("late success cannot revive a logged-out or destroyed menu", async (t) => {
  const { session, badge, calls, title } = setup(t);
  const pending = session.refresh();
  session.openEvent(title, () => {});
  assert.equal(calls[0].signal.aborted, true);
  calls[1].resolve({ authenticated: false });
  calls[0].resolve({ authenticated: true });
  await pending;
  assert.equal(badge.hidden, true);
  const late = session.refresh();
  session.dispose();
  calls[2].resolve({ authenticated: true });
  await late;
  assert.equal(badge.removed, true);
  assert.equal(badge.hidden, true);
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  assert.equal(calls.length, 3);
});

const SERVER_START = 1_800_000_000_000;

function clock(t, skew = 0) {
  const timers = createManualTimers();
  t.mock.method(globalThis, "setTimeout", timers.setTimeout);
  t.mock.method(globalThis, "clearTimeout", timers.clearTimeout);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(Date, "now", () => SERVER_START + skew + elapsed);
  return (ms) => {
    elapsed += ms;
    timers.advance(ms);
  };
}

for (const skew of [6000, -6000, 0, 86400000, -86400000]) {
  test(`delay before the check preserves a valid session (clock offset ${skew} ms)`, async (t) => {
    const { session, badge, calls, title } = setup(t);
    const advance = clock(t, skew);
    let last;
    session.openEvent(title, status => { last = status; });
    advance(7098);
    // A 12s session was checked at 7053ms. Even if a server sends its
    // wall time, we cannot tell which side of the check caused the delay.
    calls[0].resolve({
      authenticated: true, session_checked_at_ms: SERVER_START + 7053, session_remaining_ms: 4947,
    });
    await new Promise(setImmediate);
    assert.equal(last, undefined);
    assert.equal(badge.hidden, true);
    assert.deepEqual(calls.map(c => c.source), ["event", "event"]);
    advance(20);
    calls[1].resolve({ authenticated: true, session_remaining_ms: 4902 });
    await new Promise(setImmediate);
    assert.equal(last.authenticated, true);
    assert.equal(badge.hidden, false);
    advance(4881);
    assert.equal(calls.length, 2);
    assert.equal(badge.hidden, false);
    advance(1);
    assert.equal(calls.length, 3);
    assert.equal(badge.hidden, true);
    calls[2].resolve({ authenticated: false });
    await new Promise(setImmediate);
    assert.equal(last.authenticated, false);
    advance(60000);
    assert.equal(calls.length, 3);
  });

  test(`delay after the check cannot restore expired event entry (clock offset ${skew} ms)`, async (t) => {
    const { session, badge, calls, title } = setup(t);
    const advance = clock(t, skew);
    let last;
    session.openEvent(title, status => { last = status; });
    advance(7098);
    calls[0].resolve({
      authenticated: true, session_checked_at_ms: SERVER_START, session_remaining_ms: 4947, active_run_id: "run",
    });
    await new Promise(setImmediate);
    assert.equal(badge.hidden, true);
    assert.equal(last, undefined);
    assert.equal(calls.length, 2);
    calls[1].resolve({ authenticated: false, active_run_id: null });
    await new Promise(setImmediate);
    assert.equal(last.authenticated, false);
    assert.equal(last.active_run_id, null);
    assert.equal(badge.hidden, true);
    advance(60000);
    assert.equal(calls.length, 2);
  });
}

test("4s delivery delay cannot extend a 5s session, even with a large clock offset", async (t) => {
  const { session, badge, calls } = setup(t);
  const advance = clock(t, 86400000);
  const pending = session.refresh();
  advance(4000);
  calls[0].resolve({ authenticated: true, session_checked_at_ms: SERVER_START, session_remaining_ms: 5000 });
  await pending;
  advance(999);
  assert.equal(calls.length, 1);
  assert.equal(badge.hidden, false);
  advance(1);
  assert.equal(badge.hidden, true);
  assert.equal(calls.length, 2);
  calls[1].resolve({ authenticated: false });
  await new Promise(setImmediate);
  advance(60000);
  assert.equal(calls.length, 2);
});

test("two ambiguous replies stop at one confirmation without showing a login button", async (t) => {
  const { session, badge, calls, title } = setup(t);
  const advance = clock(t);
  let last;
  session.openEvent(title, status => { last = status; });
  for (let i = 0; i < 2; i++) {
    advance(5000);
    calls[i].resolve({ authenticated: true, session_remaining_ms: 5000 });
    await new Promise(setImmediate);
  }
  advance(60000);
  assert.equal(badge.hidden, true);
  assert.equal(last, null);
  assert.equal(calls.length, 2);
});

test("logout supersedes a delayed confirmation, including its timer", async (t) => {
  const { session, badge, calls } = setup(t);
  const advance = clock(t);
  const first = session.refresh();
  advance(7000);
  calls[0].resolve({ authenticated: true, session_remaining_ms: 5000 });
  await new Promise(setImmediate);
  const logout = session.refresh();
  assert.equal(calls[1].signal.aborted, true);
  calls[2].resolve({ authenticated: false });
  await logout;
  calls[1].resolve({ authenticated: true, session_remaining_ms: 5000 });
  await first;
  assert.equal(badge.hidden, true);
  advance(60000);
  assert.equal(calls.length, 3);
});
