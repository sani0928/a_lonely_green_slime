import { createHash, randomBytes } from "node:crypto";

// Cookies are host-scoped, not port-scoped. Keep Django session IDs in this
// process. A copied handle is insufficient without the origin's storage key.
const sessions = new Map();
const keyHeader = "x-slime-local-key";
const digest = key => createHash("sha256").update(key).digest("hex");

export function openSession(req, origin, cookies, flow) {
  const key = req.headers[keyHeader];
  delete req.headers[keyHeader];
  const proof = /^[a-f0-9]{64}$/.test(key ?? "") ? digest(key) : null;
  const handle = cookies.find(value => value.startsWith("sessionid="))?.slice("sessionid=".length);
  const entry = sessions.get(handle);
  const matches = entry && entry.origin === origin && entry.expires > Date.now();
  // Only a pending, anonymous login can travel without a custom header on
  // the Google navigation. Django still validates the state and PKCE flow.
  const allowed = matches && (flow === "callback"
    ? entry.pending
    : !entry.pending && proof === entry.proof);
  req.localSession = {
    origin, flow, handle: allowed ? handle : null,
    proof: flow === "callback" ? (allowed ? entry.proof : null) : proof,
  };
  const upstream = cookies.filter(value => !value.startsWith("sessionid="));
  if (allowed && flow !== "login") upstream.push("sessionid=" + entry.value);
  return upstream;
}

export function protectSession(req, cookie) {
  if (!cookie.startsWith("sessionid=")) return cookie;
  const { origin, flow, handle, proof } = req.localSession;
  const [pair, ...attributes] = cookie.split(";");
  const value = pair.slice("sessionid=".length);
  if (handle) sessions.delete(handle);
  if (!value) return cookie;
  if (!proof) return null;
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.expires <= now) sessions.delete(id);
  }
  if (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
  const lifetime = Number(cookie.match(/;\s*Max-Age=(\d+)/i)?.[1] ?? 1209600);
  const pending = flow === "login";
  const expires = now + 1000 * (pending ? Math.min(lifetime, 600) : lifetime);
  const id = randomBytes(32).toString("hex");
  sessions.set(id, { origin, value, proof, expires, pending });
  return [`sessionid=${id}`, ...attributes].join(";");
}
