/** 게임 에셋 preload (스프라이트, 오디오, 런타임 텍스처) */
import { USE_PIXEL_SPRITES } from "../config/constants.js";
import { loadDeferredBgm } from "../systems/bgmSystem.js";
import { attachLoadingScreen } from "./loadingScreen.js";

// 루트 기준 경로: /ko/ 페이지에서도 같은 파일을 가리킨다.
const AUDIO_BASE = "/assets/audio/";
const audioUrl = (file) => `${AUDIO_BASE}${file}`;

const MENU_SFX = [
  ["sfx_attack_1", "attack1.mp3"],
  ["sfx_attack_2", "attack2.mp3"],
  ["sfx_attack_3", "attack3.mp3"],
  ["sfx_play", "play.mp3"],
];

export const GAME_SFX = [
  ["sfx_attack_1", "attack1.mp3"],
  ["sfx_attack_2", "attack2.mp3"],
  ["sfx_attack_3", "attack3.mp3"],
  ["sfx_pachinko", "Pachinko.mp3"],
  ["sfx_tab", "tab.mp3"],
  ["sfx_select", "select.mp3"],
  ["sfx_alert", "alert.mp3"],
  ["sfx_boss_alert", "boss_alert.mp3"],
  ["sfx_boss_dead", "boss_dead.mp3"],
  ["sfx_clear", "clear.mp3"],
  ["sfx_clear_ending", "clear_ending.mp3"],
  ["sfx_game_over_ending", "game_over_ending.mp3"],
  ["sfx_pickup", "pickup.mp3"],
  ["sfx_pickup_fragment", "pickup_fragment.mp3"],
  ["sfx_heal", "heal.mp3"],
  ["sfx_hit", "hit.mp3"],
];

export const MENU_BGM = { key: "bgm_menu", url: audioUrl("mainmenu_bgm.mp3") };
export const GAME_BGM_PHASE1 = { key: "bgm_game_phase1", url: audioUrl("game_bgm_phase1.mp3") };
/** 진입 순서대로 로드한다. */
export const DEFERRED_GAME_BGM = [
  { key: "bgm_game_phase2", url: audioUrl("game_bgm_phase2.mp3") },
  { key: "bgm_game_phase3", url: audioUrl("game_bgm_phase3.mp3") },
];

/** 메인 메뉴 preload. 메뉴 BGM은 화면을 띄운 뒤 백그라운드로 받는다. */
export function preloadMenu(scene) {
  if (USE_PIXEL_SPRITES) {
    scene.load.spritesheet(
      "entities",
      "/assets/sprites/player_and_monsters.png",
      { frameWidth: 128, frameHeight: 128 }
    );
  }
  for (const [key, file] of MENU_SFX) {
    scene.load.audio(key, audioUrl(file));
  }

  attachLoadingScreen(scene, { messageKey: "loading.menu" });
  scene.events?.once?.("create", () => loadDeferredBgm(scene, [MENU_BGM]));
}

export function preloadGame(scene) {
  if (USE_PIXEL_SPRITES) {
    scene.load.spritesheet(
      "entities",
      "/assets/sprites/player_and_monsters.png",
      { frameWidth: 128, frameHeight: 128 }
    );
    scene.load.spritesheet(
      "bosses",
      "/assets/sprites/bosses.png",
      { frameWidth: 128, frameHeight: 128 }
    );
    scene.load.spritesheet("coins", "/assets/sprites/coins.png", {
      frameWidth: 128,
      frameHeight: 128,
    });
    scene.load.json("coins_manifest", "/assets/sprites/coins_manifest.json");
    scene.load.spritesheet("fragments", "/assets/sprites/fragment.png", {
      frameWidth: 128,
      frameHeight: 128,
    });
    scene.load.json("fragments_manifest", "/assets/sprites/fragment_manifest.json");
    scene.load.image("pachinko_ticket", "/assets/sprites/pachinko_ticket.png");
    scene.load.image("health_potion", "/assets/sprites/health_potion.png");

    const gfx = scene.add.graphics();
    gfx.fillStyle(0xb0bec5, 1);
    gfx.fillRect(0, 0, 6, 6);
    gfx.generateTexture("bullet", 6, 6);
    gfx.destroy();
  } else {
    const gfx = scene.add.graphics();
    gfx.fillStyle(0x4caf50, 1);
    gfx.fillRect(0, 0, 24, 24);
    gfx.generateTexture("player", 24, 24);
    gfx.clear();
    gfx.fillStyle(0xf44336, 1);
    gfx.fillRect(0, 0, 20, 20);
    gfx.generateTexture("enemy", 20, 20);
    gfx.clear();
    gfx.fillStyle(0xffd54f, 1);
    gfx.fillCircle(10, 10, 10);
    gfx.generateTexture("shooter", 20, 20);
    gfx.clear();
    gfx.fillStyle(0xffeb3b, 1);
    gfx.fillRect(0, 0, 8, 8);
    gfx.generateTexture("coin", 8, 8);
    gfx.clear();
    gfx.fillStyle(0xffe082, 1);
    gfx.fillRect(0, 0, 18, 12);
    gfx.lineStyle(2, 0x6d4c41, 1);
    gfx.strokeRect(0, 0, 18, 12);
    gfx.generateTexture("pachinko_ticket", 18, 12);
    gfx.clear();
    gfx.fillStyle(0xff5f8f, 1);
    gfx.fillRoundedRect(3, 5, 14, 14, 3);
    gfx.lineStyle(2, 0x3a1020, 1);
    gfx.strokeRoundedRect(3, 5, 14, 14, 3);
    gfx.fillStyle(0xffc1d4, 1);
    gfx.fillRect(7, 2, 6, 5);
    gfx.generateTexture("health_potion", 20, 20);
    gfx.clear();
    gfx.fillStyle(0xb0bec5, 1);
    gfx.fillRect(0, 0, 6, 6);
    gfx.generateTexture("bullet", 6, 6);
    gfx.destroy();
  }

  for (const [key, file] of GAME_SFX) {
    scene.load.audio(key, audioUrl(file));
  }
  scene.load.audio(GAME_BGM_PHASE1.key, GAME_BGM_PHASE1.url);

  attachLoadingScreen(scene, { messageKey: "loading.game" });
  // Phase2·3 BGM은 플레이가 시작된 뒤 백그라운드로 받는다.
  scene.events?.once?.("create", () => loadDeferredBgm(scene, DEFERRED_GAME_BGM));
}
