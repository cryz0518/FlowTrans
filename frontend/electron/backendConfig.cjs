const { readFileSync } = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("node:util");

function readOptional(file, parse) {
  try {
    return parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

function httpOrigin(value, name) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash || url.port === "0") {
    throw new Error(`${name} must be an HTTP(S) origin`);
  }
  return url.origin;
}

const packaged = Boolean(process.versions.electron && !process.defaultApp);
const configurationDirectory = packaged
  ? process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath)
  : path.resolve(__dirname, "../..");
const env = readOptional(path.join(configurationDirectory, ".env"), parseEnv);
const built = packaged ? readOptional(path.resolve(__dirname, "../dist/flowtrans-config.json"), JSON.parse) : {};
const backendUrl = httpOrigin(
  process.env.FLOWTRANS_BACKEND_URL || env.FLOWTRANS_BACKEND_URL || built.backendUrl || "http://127.0.0.1:8000",
  "FLOWTRANS_BACKEND_URL",
);
const devServerUrl = packaged ? undefined : httpOrigin(
  process.env.VITE_DEV_SERVER_URL || env.VITE_DEV_SERVER_URL || "http://localhost:5173", "VITE_DEV_SERVER_URL",
);
if (devServerUrl?.startsWith("https:")) {
  throw new Error("VITE_DEV_SERVER_URL must use HTTP for the local development server");
}
const isDev = !packaged && (process.argv.includes("--dev") || Boolean(process.env.VITE_DEV_SERVER_URL));
const openDevTools = isDev && (process.env.ELECTRON_OPEN_DEVTOOLS ?? env.ELECTRON_OPEN_DEVTOOLS) === "1";

module.exports = { backendUrl, devServerUrl, isDev, openDevTools };
