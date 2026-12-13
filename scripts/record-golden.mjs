import { readdir, readFile, writeFile } from "node:fs/promises";

import { replayGolden, s4bFixture } from "../tests/core/replayHarness.js";

const directory = new URL("../tests/core/golden/", import.meta.url);
const files = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
const updates = [];

// Check every fixture's hand-written expectations before replacing any hash.
for (const name of files) {
  const path = new URL(name, directory);
  const fixture = JSON.parse(await readFile(path, "utf8"));
  updates.push({ name, path, fixture, ...replayGolden(s4bFixture(fixture)) });
}

for (const { name, path, fixture, hash, traceHash } of updates) {
  if (fixture.s4b.hash !== hash || fixture.s4b.traceHash !== traceHash) {
    await writeFile(path, `${JSON.stringify({ ...fixture, s4b: { ...fixture.s4b, hash, traceHash } }, null, 2)}\n`, "utf8");
  }
  console.log(`${name} ${hash} ${traceHash}`);
}
