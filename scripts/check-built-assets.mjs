import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";

const dist = new URL("../dist/", import.meta.url);
const origin = "https://game.test";
const stopBoot = new Error("Stop after capturing Phaser configuration");

// Start the built entry far enough to capture the Phaser loader configuration.
// Rendering and audio playback are outside this check.
let gameConfig;
let onLoad;
globalThis.Phaser = {
  Scene: class {},
  Scale: {},
  Game: class {
    constructor(config) {
      gameConfig = config;
      throw stopBoot;
    }
  },
};
globalThis.document = {
  createElement: () => ({ relList: { supports: () => true } }),
};
Object.defineProperty(globalThis, "localStorage", {
  value: { getItem: () => null, setItem() {} },
});
globalThis.fetch = async () => new Response("{}");

for (const route of ["/", "/ko/"]) {
  const page = new URL(route, origin);
  const html = await readFile(new URL(`${route.slice(1)}index.html`, dist), "utf8");
  const manifestPath = html.match(/<link rel="manifest" href="([^"]+)"/)?.[1];
  assert.ok(manifestPath, `${route} is missing its manifest`);
  const manifest = new URL(manifestPath, page);
  const { icons } = JSON.parse(await readFile(new URL(manifest.pathname.slice(1), dist), "utf8"));
  for (const icon of icons) {
    const url = new URL(icon.src, manifest);
    assert.equal(url.origin, origin);
    assert.ok((await stat(new URL(url.pathname.slice(1), dist))).isFile(), url.pathname);
  }
  const script = html.match(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/);
  assert.ok(script, `${route} is missing its built module entry`);
  const entry = new URL(new URL(script[1], page).pathname.slice(1), dist);
  const bundle = await readFile(entry, "utf8");
  const assets = new Set(
    Array.from(
      bundle.matchAll(/"((?:\.{1,2}\/|\/)?assets\/(?:audio|sprites)\/[\w.-]+)"/g),
      ([, asset]) => asset,
    ),
  );
  assert.equal(assets.size, 29, `${route} must reference all game and menu assets`);
  for (const asset of assets) {
    if (asset.includes("/audio/")) assert.match(asset, /\.mp3$/, `${asset} must use the shared MP3 audio format`);
  }

  gameConfig = undefined;
  onLoad = undefined;
  globalThis.window = {
    location: page,
    addEventListener(event, listener) {
      if (event === "load") onLoad = listener;
    },
  };
  // Both pages can share one bundle. Evaluate it independently for each route.
  entry.searchParams.set("route", route);
  await import(entry.href);
  assert.ok(onLoad, `${route} is missing its game startup callback`);
  await assert.rejects(onLoad, (error) => error === stopBoot);

  const { baseURL = "", path = "" } = gameConfig.loader ?? {};
  for (const asset of assets) {
    const request = new URL(`${baseURL}${path}${asset}`, page);
    assert.equal(request.origin, origin, `${route} requested ${asset} from another origin`);
    assert.match(request.pathname, /^\/assets\//, `${route} resolved ${asset} incorrectly`);
    const file = await stat(new URL(request.pathname.slice(1), dist));
    assert.ok(file.isFile() && file.size > 0, `${request.pathname} must be a built file`);
  }
  console.log(`${route}: verified ${assets.size} built asset paths`);
}
