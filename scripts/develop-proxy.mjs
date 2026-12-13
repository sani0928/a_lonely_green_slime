// Used only by npm run dev. Railway builds and the local stack use vite.config.js.
export const frontend = "https://frontend-develop-9127566e.up.railway.app";
const events = "wss://nodejs-develop-231c841b.up.railway.app";
const host = "127.0.0.1";
const cookiePrefix = "__Host-slime-dev-";

function isLocal(req) {
  const authority = `${host}:${req.socket.localPort}`;
  const origin = `http://${authority}`;
  const headers = req.headers;
  if (headers.host !== authority) return false;
  const site = headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return false;
  if (headers.referer && !headers.referer.startsWith(origin + "/")) return false;
  if (headers.origin !== undefined) return headers.origin === origin;
  return !headers.upgrade && ["GET", "HEAD"].includes(req.method);
}

function prepareRequest(req) {
  // Ports share cookies. Only relay cookies issued through this proxy.
  const cookies = (req.headers.cookie || "").split(/;\s*/)
    .filter(value => value.startsWith(cookiePrefix))
    .map(value => value.slice(cookiePrefix.length));
  for (const key of Object.keys(req.headers)) {
    if (/^(cookie|authorization|forwarded|x-forwarded-.*|x-real-ip)$/.test(key)) delete req.headers[key];
  }
  if (cookies.length && !req.headers.upgrade) req.headers.cookie = cookies.join("; ");
  if (req.headers.origin) req.headers.origin = frontend;
  if (req.headers.referer) req.headers.referer = frontend + "/";
}

function configureApi(proxy) {
  proxy.on("proxyRes", response => {
    const headers = response.headers;
    if (headers["set-cookie"]) {
      // Django can omit Secure on expiry. __Host- requires it even on deletion.
      headers["set-cookie"] = headers["set-cookie"].map(value =>
        cookiePrefix + value + (/;\s*Secure(?:;|$)/i.test(value) ? "" : "; Secure")
      );
    }
    // Never let an upstream redirect take a local request to another service.
    if (headers.location) {
      delete headers.location;
      if (response.statusCode >= 300 && response.statusCode < 400) response.statusCode = 502;
    }
  });
}

const routes = /^\/(api|auth)(?:\/|\?|$)/;
const socketPath = "/__event";
const localRoutes = {
  name: "develop-routes",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const path = req.url.split("?")[0];
      if (path === "/ko") {
        return res.writeHead(302, { Location: req.url.replace("/ko", "/ko/") }).end();
      }
      if (!routes.test(req.url)) return next();
      if (!isLocal(req)) return res.writeHead(403).end();
      if (!/^\/[a-zA-Z0-9_/-]+$/.test(path) || path.includes("//") || /^\/api\/events\/internal(\/|$)/.test(path)) {
        return res.writeHead(404).end();
      }
      // Google returns to Railway. Start there too so its state cookie survives.
      if (path === "/auth/google/login/" && req.method === "GET") {
        return res.writeHead(302, { Location: frontend + path }).end();
      }
      prepareRequest(req);
      next();
    });

    // Vite's HTTP middleware and proxy bypass do not run for WS upgrades.
    server.httpServer.prependListener("upgrade", (req, socket) => {
      if (req.url !== socketPath) return;
      if (!isLocal(req)) {
        req.url = ""; // prevent the subsequent proxy listener from matching
        socket.destroy();
        return;
      }
      prepareRequest(req);
    });
  },
};

export const developConfig = {
  configFile: false,
  envFile: false,
  appType: "mpa",
  define: {
    "import.meta.env.VITE_GAME_API_BASE_URL": "window.location.origin",
    "import.meta.env.DEV_EVENT_WS_URL": `"ws://" + window.location.host + "${socketPath}"`,
  },
  plugins: [localRoutes],
  server: {
    host,
    cors: false,
    headers: { "Content-Security-Policy": "connect-src 'self' ws://127.0.0.1:*" },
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
