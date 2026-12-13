import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { developConfig, frontend } from "./develop-proxy.mjs";

// npm ci removes node_modules, so only run it on a fresh checkout. Use npm's
// own JS entry point to avoid .cmd shims and quoting issues on Windows.
if (!existsSync("node_modules")) {
  console.log("첫 실행입니다. 잠금 파일 기준으로 프런트 의존성을 설치합니다.");
  const install = spawnSync(process.execPath, [
    process.env.npm_execpath, "ci", "--include=dev", "--include=optional",
    "--ignore-scripts", "--no-audit", "--no-fund",
  ], { stdio: "inherit" });
  if (install.error) throw install.error;
  if (install.status !== 0) process.exit(install.status ?? 1);
}

if (!existsSync("node_modules/vite/package.json")) {
  throw new Error("기존 node_modules에 Vite가 없습니다. npm install --include=dev 후 다시 실행하세요.");
}

const { createServer } = await import("vite");
const server = await createServer(developConfig);
await server.listen();
console.log(`Railway develop 공유 데이터 사용 · API ${frontend}`);
server.printUrls();
server.bindCLIShortcuts({ print: true });
