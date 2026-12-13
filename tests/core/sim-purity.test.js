import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseAst } from "vite";

const core = new URL("../../src/core/", import.meta.url);
const forbidden = new Set([
  "Date", "performance", "Phaser", "window", "document", "navigator", "HTMLElement",
  "localStorage", "sessionStorage", "requestAnimationFrame", "crypto", "randomFrom", "randomInt",
]);

function checkNode(node, path) {
  if (node === null || typeof node !== "object") return;
  if (node.type === "Identifier") assert.ok(!forbidden.has(node.name), `${path}: ${node.name}`);
  if (node.type === "MemberExpression" && node.object.name === "Math") {
    assert.notEqual(node.property.name ?? node.property.value, "random", path);
  }
  assert.notEqual(node.type, "ImportExpression", path);
  for (const child of Object.values(node)) checkNode(child, path);
}

test("the entire static simulation graph is deterministic and framework-free", () => {
  const visited = new Set();
  function visit(url) {
    assert.ok(url.href.startsWith(core.href), url.href);
    const path = url.href.slice(core.href.length);
    if (visited.has(path)) return;
    visited.add(path);
    assert.notEqual(path, "random.js");
    const ast = parseAst(readFileSync(url, "utf8"));
    checkNode(ast, path);
    for (const statement of ast.body) {
      if (!statement.source) continue;
      // Includes side-effect imports, export * and named re-exports.
      const specifier = statement.source.value;
      assert.ok(specifier.startsWith("."), `${path}: ${specifier}`);
      visit(new URL(specifier, url));
    }
  }
  visit(new URL("sim/index.js", core));
  for (const name of ["rng", "balance", "runState", "combatState", "difficulty", "movement",
    "enemyRules", "cellRules", "collisionRules", "upgradeRules"]) {
    assert.ok(visited.has(name + ".js"), name);
  }
});
