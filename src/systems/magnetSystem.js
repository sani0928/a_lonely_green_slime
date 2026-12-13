/** Coin magnet effect: pull nearby coins toward the player. */

import { BALANCE } from "../core/balance.js";
import { hasBadge } from "./badgeSystem.js";

const { magnet, modes: { regular } } = BALANCE;

export function applyMagnetEffects(scene, dt) {
  const player = scene.player;
  if (!player || !scene.coins) return;

  const hasStrongMagnet = hasBadge(scene, "strong_magnet");
  const radius = hasStrongMagnet ? regular.strongMagnetRadius : magnet.radius;
  const pullSpeed = hasStrongMagnet ? regular.strongMagnetPullSpeed : magnet.pullSpeed;
  const radiusSq = radius * radius;

  scene.coins.children.iterate((obj) => {
    if (!obj || !obj.active) return;
    const dx = player.x - obj.x;
    const dy = player.y - obj.y;
    const distSq = dx * dx + dy * dy;
    if (distSq <= 0 || distSq > radiusSq) return;

    const dist = Math.sqrt(distSq) || 1;
    const vx = (dx / dist) * pullSpeed;
    const vy = (dy / dist) * pullSpeed;
    if (obj.body && obj.body.setVelocity) {
      obj.body.setVelocity(vx, vy);
    } else if (obj.setVelocity) {
      obj.setVelocity(vx, vy);
    } else {
      obj.x += vx * dt;
      obj.y += vy * dt;
    }
  });
}
