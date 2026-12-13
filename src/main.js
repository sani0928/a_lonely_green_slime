// Phaser bootstrap and scene registration.
import { BALANCE } from "./core/balance.js";
import MainMenuScene from "./scenes/MainMenuScene.js";
import GameScene from "./scenes/GameScene.js";
import EventGameScene from "./scenes/EventGameScene.js";
import { setupOverlayCallbacks } from "./ui/overlayUi.js";
import { detectLocale, setLocale } from "./i18n.js";

const config = {
  type: Phaser.AUTO,
  transparent: true,
  parent: "game-container",
  loader: {
    // Resolve shared assets from the site root, including on /ko/.
    baseURL: "/",
  },
  render: {
    antialias: false,
    pixelArt: true,
    roundPixels: true,
  },
  scale: {
    mode: Phaser.Scale.RESIZE,
    autoCenter: Phaser.Scale.CENTER_BOTH,
    width: BALANCE.modes.regular.logicalWidth,
    height: BALANCE.modes.regular.logicalHeight,
  },
  physics: {
    default: "arcade",
    arcade: {
      debug: false,
      gravity: { y: 0 },
    },
  },
  scene: [MainMenuScene, GameScene, EventGameScene],
};

window.addEventListener("load", async () => {
  const path = (typeof window !== "undefined" && window.location && window.location.pathname) || "/";
  const locale = path.startsWith("/ko/") ? "ko" : detectLocale();
  await setLocale(locale);
  const game = new Phaser.Game(config);
  setupOverlayCallbacks(game);
});

