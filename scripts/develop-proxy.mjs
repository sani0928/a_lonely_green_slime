import { openSession, protectSession } from "./local-session.mjs";

// Used only by npm run dev. Railway builds and the local stack use vite.config.js.
export const frontend = "https://frontend-develop-9127566e.up.railway.app";
const events = "wss://nodejs-develop-231c841b.up.railway.app";
const host = "127.0.0.1";
export const devPorts = [5173, 5174];
const localHosts = [host, "localhost"];
const cookiePrefix = req => `__Host-slime-dev-${req.socket.localPort}-`;
const loginPath = "/auth/google/login/";
const callbackPath = "/auth/google/callback/";
const google = "https://accounts.google.com";

// Match the socket as well as Host. Neither forwarded headers nor query
// strings get to select a callback or another dev server's cookie namespace.
function localOrigin(req) {
  const port = req.socket.localPort;
  if (!devPorts.includes(port)) return null;
  const name = localHosts.find(value => req.headers.host === `${value}:${port}`);
  return name ? `http://${name}:${port}` : null;
}

function allowedRedirect(req, path, location) {
  if (path === callbackPath) {
    return location === "/?event_signup=1" || location === "/ko/?event_signup=1";
  }
  if (path !== loginPath) return false;
  try {
    const url = new URL(location);
    return url.origin === google && !url.username && !url.password && !url.hash &&
      url.pathname === "/o/oauth2/v2/auth" &&
      url.searchParams.getAll("redirect_uri").length === 1 &&
      url.searchParams.get("redirect_uri") === localOrigin(req) + callbackPath;
  } catch {
    return false;
  }
}

function isLocal(req, origin) {
  const headers = req.headers;
  const site = headers["sec-fetch-site"];
  // Only Google's top-level GET may arrive cross-site. Django verifies the
  // original session, state, redirect URI, nonce and PKCE verifier.
  if (req.url.split("?")[0] === callbackPath && req.method === "GET" && site === "cross-site") {
    return !headers.upgrade && headers["sec-fetch-mode"] === "navigate" &&
      headers["sec-fetch-dest"] === "document" &&
      (!headers.origin || headers.origin === google) &&
      (!headers.referer || headers.referer.startsWith(google + "/") || headers.referer.startsWith(origin + "/"));
  }
  if (site && site !== "same-origin" && site !== "none") return false;
  if (headers.referer && !headers.referer.startsWith(origin + "/")) return false;
  if (headers.origin !== undefined) return headers.origin === origin;
  return !headers.upgrade && ["GET", "HEAD"].includes(req.method);
}

function prepareRequest(req, origin, path) {
  // Ports share cookies. Only relay cookies issued through this proxy.
  const prefix = cookiePrefix(req);
  const cookies = (req.headers.cookie || "").split(/;\s*/)
    .filter(value => value.startsWith(prefix))
    .map(value => value.slice(prefix.length));
  for (const key of Object.keys(req.headers)) {
    if (/^(cookie|authorization|forwarded|x-forwarded-.*|x-real-ip|x-slime-local-oauth)$/.test(key)) delete req.headers[key];
  }
  if (req.headers.upgrade) {
    delete req.headers["x-slime-local-key"];
  } else {
    const flow = path === loginPath ? "login" : path === callbackPath ? "callback" : "api";
    const upstream = openSession(req, origin, cookies, flow);
    if (upstream.length) req.headers.cookie = upstream.join("; ");
  }
  if (req.headers.origin) req.headers.origin = frontend;
  if (req.headers.referer) req.headers.referer = frontend + "/";
}

function configureApi(proxy) {
  proxy.on("error", (_error, req) => {
    // Vite's proxy error logger includes the request URL.
    if (req.url.startsWith(callbackPath)) req.url = callbackPath;
  });
  proxy.on("proxyRes", (response, req) => {
    const path = req.url.split("?")[0];
    const headers = response.headers;
    if (path === loginPath || path === callbackPath) {
      headers["cache-control"] = "no-store";
      headers["referrer-policy"] = "no-referrer";
    }
    if (headers.location && !(response.statusCode === 302 && allowedRedirect(req, path, headers.location))) {
      delete headers.location;
      if (response.statusCode >= 300 && response.statusCode < 400) {
        delete headers["set-cookie"];
        response.statusCode = 502;
      }
    }
    if (headers["set-cookie"]) {
      // Django can omit Secure on expiry. __Host- requires it even on deletion.
      headers["set-cookie"] = headers["set-cookie"]
        .map(value => protectSession(req, value)).filter(Boolean)
        .map(value => cookiePrefix(req) + value + (/;\s*Secure(?:;|$)/i.test(value) ? "" : "; Secure"));
    }
    // A same-origin fetch supplies the key. Return only the checked Location
    // to that fetch so it can navigate without sending the header to Google.
    if (path === loginPath && headers.location && req.localSession.proof) response.statusCode = 200;
  });
}

const routes = /^\/(api|auth)(?:\/|\?|$)/;
const socketPath = "/__event";
const localRoutes = {
  name: "develop-routes",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const origin = localOrigin(req);
      if (!origin) return res.writeHead(403).end();
      const path = req.url.split("?")[0];
      if (path === "/ko") {
        return res.writeHead(302, { Location: req.url.replace("/ko", "/ko/") }).end();
      }
      if (!routes.test(req.url)) return next();
      if (!isLocal(req, origin)) return res.writeHead(403).end();
      if (!/^\/[a-zA-Z0-9_/-]+$/.test(path) || path.includes("//") || /^\/api\/events\/internal(\/|$)/.test(path)) {
        return res.writeHead(404).end();
      }
      prepareRequest(req, origin, path);
      if (path === loginPath || path === callbackPath) {
        if (req.method !== "GET") return res.writeHead(405).end();
        req.headers["x-slime-local-oauth"] = origin;
      }
      next();
    });

    // Vite's HTTP middleware and proxy bypass do not run for WS upgrades.
    server.httpServer.prependListener("upgrade", (req, socket) => {
      const origin = localOrigin(req);
      if (!origin || (req.url === socketPath && !isLocal(req, origin))) {
        req.url = ""; // prevent the subsequent proxy listener from matching
        socket.destroy();
        return;
      }
      if (req.url === socketPath) prepareRequest(req, origin, socketPath);
    });
  },
};

export const developConfig = {
  configFile: false,
  envFile: false,
  appType: "mpa",
  define: {
    "import.meta.env.VITE_GAME_API_BASE_URL": "window.location.origin",
    "import.meta.env.LOCAL_GOOGLE_LOGIN": "true",
    "import.meta.env.DEV_EVENT_WS_URL": `"ws://" + window.location.host + "${socketPath}"`,
  },
  plugins: [localRoutes],
  server: {
    host,
    port: devPorts[0],
    strictPort: true,
    cors: false,
    headers: {
      "Content-Security-Policy": "connect-src 'self' " +
        localHosts.flatMap(name => devPorts.map(port => `ws://${name}:${port}`)).join(" "),
    },
    proxy: {
      [routes.source]: {
        target: frontend, changeOrigin: true, configure: configureApi,
      },
      [`^${socketPath}$`]: {
        target: events, changeOrigin: true, ws: true, rewrite: () => "/",
        bypass: () => false,
      },
    },
  },
};
