import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { reuseDevelopmentWeb } from "./dev-web-reuse.mjs";
import { ensureDevelopmentAuthServer } from "./dev-auth-server.mjs";
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const env = { ...process.env };
const cargo = join(root, ".local", "toolchains", "cargo");
if (!env.CARGO_HOME && existsSync(join(cargo, "bin", "cargo.exe"))) {
  env.CARGO_HOME = cargo;
  env.RUSTUP_HOME = join(root, ".local", "toolchains", "rustup");
  env.PATH = join(cargo, "bin") + ";" + (env.PATH ?? env.Path ?? "");
  delete env.Path;
}
const dev = process.argv.includes("--dev");
if (dev) env.INBORA_DEV_NODE = process.execPath;
const args = [
  join(root, "node_modules", "@tauri-apps", "cli", "tauri.js"),
  dev ? "dev" : "build",
];
let devAuth = null;
let closingAuth = null;
const closeDevAuth = () => {
  if (!devAuth) return Promise.resolve();
  closingAuth ??= devAuth.close().catch(() => {});
  return closingAuth;
};
const onSignal = (signal) => {
  void closeDevAuth().finally(() => {
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
};
if (dev) {
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}
try {
  if (!dev) args.push("--ci", "--", "--locked");
  else {
    const reuseWeb = await reuseDevelopmentWeb(root);
    devAuth = await ensureDevelopmentAuthServer(root, env);
    if (devAuth.url && !env.INBORA_AUTH_SERVER_URL?.trim()) {
      env.INBORA_AUTH_SERVER_URL = devAuth.url;
    }
    const configuration = join(root, ".local", "desktop-dev.conf.json");
    mkdirSync(join(root, ".local"), { recursive: true });
    writeFileSync(configuration, JSON.stringify({ identifier: "app.inbora.development",
      ...(reuseWeb?{build:{beforeDevCommand:null}}:{}),app: { windows: [{
      label: "main", title: "inbora · 开发调试", width: 1240, height: 800, minWidth: 900, minHeight: 640,
      dataDirectory: join(root, ".local", "desktop-dev-webview"),
    }] } }));
    args.push("--config", configuration);
  }
  const result = spawnSync(process.execPath, args, {
    cwd: join(root, "desktop"),
    env,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await closeDevAuth();
  if (dev) {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
