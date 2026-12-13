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

test("expiry triggers one check, with no periodic polling", async (t) => {
  const { session, badge, calls } = setup(t);
  const timers = createManualTimers();
  t.mock.method(globalThis, "setTimeout", timers.setTimeout);
  t.mock.method(globalThis, "clearTimeout", timers.clearTimeout);
  t.mock.method(Date, "now", () => 100);
  const pending = session.refresh();
  calls[0].resolve({ authenticated: true, session_remaining_ms: 60000 });
  await pending;
  timers.advance(59999);
  assert.equal(calls.length, 1);
  assert.equal(badge.hidden, false);
  timers.advance(1);
  assert.equal(badge.hidden, true);
  calls[1].resolve({ authenticated: false });
  await new Promise(setImmediate);
  timers.advance(120000);
  assert.equal(calls.length, 2);
  assert.equal(badge.hidden, true);
});
