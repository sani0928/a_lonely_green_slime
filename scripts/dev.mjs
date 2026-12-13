import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { developConfig, devPorts, frontend } from "./develop-proxy.mjs";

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
const args = process.argv.slice(2);
const ports = args.length ? devPorts.filter(port =>
  args.length === 2 && args[0] === "--port" && args[1] === String(port)
) : devPorts;
if (!ports.length) throw new Error("npm run dev 또는 npm run dev -- --port 5174를 사용하세요.");

// Vite's automatic port search is unbounded. Only try registered OAuth ports.
let server;
for (const port of ports) {
  const candidate = await createServer({
    ...developConfig, server: { ...developConfig.server, port },
  });
  let occupied = false;
  const onError = error => { occupied = error.code === "EADDRINUSE"; };
  candidate.httpServer.once("error", onError);
  try {
    await candidate.listen();
    server = candidate;
    break;
  } catch (error) {
    await candidate.close();
    if (!occupied) throw error;
    console.warn(`${port} 포트가 사용 중입니다.`);
  } finally {
    candidate.httpServer.off("error", onError);
  }
}
if (!server) throw new Error("선택한 Google 로그인용 포트가 사용 중입니다. 기존 서버를 확인하세요.");
console.log(`Railway develop 공유 데이터 사용 · API ${frontend}`);
server.printUrls();
server.bindCLIShortcuts({ print: true });
