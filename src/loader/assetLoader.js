/** 게임 에셋 preload (스프라이트, 오디오, 런타임 텍스처) */
import { USE_PIXEL_SPRITES } from "../config/constants.js";
import { loadDeferredBgm, registerBgmSources } from "../systems/bgmSystem.js";
import { installSafeSoundPlayback } from "../systems/soundGuard.js";
import { attachLoadingScreen } from "./loadingScreen.js";

// 상대 경로는 main.js의 loader.baseURL("/") 기준으로 풀려 /ko/에서도 같은 파일을 가리킨다.
// scripts/check-built-assets.mjs가 번들의 경로 문자열을 검사하므로 전체 경로를 그대로 적는다.

const MENU_SFX = [
  ["sfx_attack_1", "assets/audio/attack1.mp3"],
  ["sfx_attack_2", "assets/audio/attack2.mp3"],
  ["sfx_attack_3", "assets/audio/attack3.mp3"],
  ["sfx_play", "assets/audio/play.mp3"],
];

export const GAME_SFX = [
  ["sfx_attack_1", "assets/audio/attack1.mp3"],
  ["sfx_attack_2", "assets/audio/attack2.mp3"],
  ["sfx_attack_3", "assets/audio/attack3.mp3"],
  ["sfx_pachinko", "assets/audio/Pachinko.mp3"],
  ["sfx_tab", "assets/audio/tab.mp3"],
  ["sfx_select", "assets/audio/select.mp3"],
  ["sfx_alert", "assets/audio/alert.mp3"],
  ["sfx_boss_alert", "assets/audio/boss_alert.mp3"],
  ["sfx_boss_dead", "assets/audio/boss_dead.mp3"],
  ["sfx_clear", "assets/audio/clear.mp3"],
  ["sfx_clear_ending", "assets/audio/clear_ending.mp3"],
  ["sfx_game_over_ending", "assets/audio/game_over_ending.mp3"],
  ["sfx_pickup", "assets/audio/pickup.mp3"],
  ["sfx_pickup_fragment", "assets/audio/pickup_fragment.mp3"],
  ["sfx_heal", "assets/audio/heal.mp3"],
  ["sfx_hit", "assets/audio/hit.mp3"],
];

export const MENU_BGM = { key: "bgm_menu", url: "assets/audio/mainmenu_bgm.mp3" };
export const GAME_BGM_PHASE1 = { key: "bgm_game_phase1", url: "assets/audio/game_bgm_phase1.mp3" };
/** 진입 순서대로 로드한다. */
export const DEFERRED_GAME_BGM = [
  { key: "bgm_game_phase2", url: "assets/audio/game_bgm_phase2.mp3" },
  { key: "bgm_game_phase3", url: "assets/audio/game_bgm_phase3.mp3" },
];

/** BGM은 없으면 음악 없이 진행할 수 있으므로 로딩 실패로 보지 않는다. */
const isBgmFile = (file) => file.type === "audio" && String(file.key).startsWith("bgm_");

/** 메인 메뉴 preload. 메뉴 BGM은 화면을 띄운 뒤 백그라운드로 받는다. */
export function preloadMenu(scene) {
  if (USE_PIXEL_SPRITES) {
    scene.load.spritesheet(
      "entities",
      "assets/sprites/player_and_monsters.png",
      { frameWidth: 128, frameHeight: 128 }
    );
  }
  for (const [key, url] of MENU_SFX) {
    scene.load.audio(key, url);
  }

  installSafeSoundPlayback(scene);
  // create()의 playSceneBgm이 곧바로 요청할 수 있도록 출처를 먼저 등록한다.
  registerBgmSources([MENU_BGM]);
  attachLoadingScreen(scene, { messageKey: "loading.menu", isOptionalFile: isBgmFile });
  scene.events?.once?.("create", () => loadDeferredBgm(scene, [MENU_BGM]));
}

export function preloadGame(scene) {
  if (USE_PIXEL_SPRITES) {
    scene.load.spritesheet(
      "entities",
      "assets/sprites/player_and_monsters.png",
      { frameWidth: 128, frameHeight: 128 }
    );
    scene.load.spritesheet(
      "bosses",
      "assets/sprites/bosses.png",
      { frameWidth: 128, frameHeight: 128 }
    );
    scene.load.spritesheet("coins", "assets/sprites/coins.png", {
      frameWidth: 128,
      frameHeight: 128,
    });
    scene.load.json("coins_manifest", "assets/sprites/coins_manifest.json");
    scene.load.spritesheet("fragments", "assets/sprites/fragment.png", {
      frameWidth: 128,
      frameHeight: 128,
    });
    scene.load.json("fragments_manifest", "assets/sprites/fragment_manifest.json");
    scene.load.image("pachinko_ticket", "assets/sprites/pachinko_ticket.png");
    scene.load.image("health_potion", "assets/sprites/health_potion.png");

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

  for (const [key, url] of GAME_SFX) {
    scene.load.audio(key, url);
  }
  scene.load.audio(GAME_BGM_PHASE1.key, GAME_BGM_PHASE1.url);

  installSafeSoundPlayback(scene);
  // Phase1 BGM은 실패해도 진행하고, 재생할 때 bgmSystem이 다시 받는다.
  registerBgmSources([GAME_BGM_PHASE1, ...DEFERRED_GAME_BGM]);
  attachLoadingScreen(scene, { messageKey: "loading.game", isOptionalFile: isBgmFile });
  // Phase2·3 BGM은 플레이가 시작된 뒤 백그라운드로 받는다.
  scene.events?.once?.("create", () => loadDeferredBgm(scene, DEFERRED_GAME_BGM));
}
