import { readdir, readFile, writeFile } from "node:fs/promises";

import { replayGolden } from "../tests/core/replayHarness.js";

const directory = new URL("../tests/core/golden/", import.meta.url);
const files = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
const updates = [];

// Check every fixture's hand-written expectations before replacing any hash.
for (const name of files) {
  const path = new URL(name, directory);
  const fixture = JSON.parse(await readFile(path, "utf8"));
  updates.push({ name, path, fixture, hash: replayGolden(fixture) });
}

for (const { name, path, fixture, hash } of updates) {
  if (fixture.hash !== hash) await writeFile(path, `${JSON.stringify({ ...fixture, hash }, null, 2)}\n`, "utf8");
  console.log(`${name} ${hash}`);
}
