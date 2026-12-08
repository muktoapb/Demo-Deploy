const path = require("node:path");

const rootDir = path.resolve(__dirname, "..");
const baseDomain = normalizeDomain(process.env.BASE_DOMAIN || "localhost");

const config = {
  rootDir,
  port: parsePositiveInteger(process.env.PORT || "3000", "PORT"),
  baseDomain,
  publicProtocol:
    process.env.PUBLIC_PROTOCOL || (baseDomain === "localhost" ? "http" : "https"),
  adminUser: (process.env.ADMIN_USER || "admin").trim(),
  adminPassword: process.env.ADMIN_PASSWORD || "changeme",
  sessionSecret:
    process.env.SESSION_SECRET ||
    "replace-this-secret-before-running-in-production",
  dataDir: path.resolve(process.env.DATA_DIR || path.join(rootDir, "data")),
  maxUploadMb: parsePositiveInteger(process.env.MAX_UPLOAD_MB || "100", "MAX_UPLOAD_MB")
};

config.maxUploadBytes = config.maxUploadMb * 1024 * 1024;
config.sitesDir = path.join(config.dataDir, "sites");
config.tmpDir = path.join(config.dataDir, "tmp");
config.registryPath = path.join(config.dataDir, "sites.json");
config.isDefaultPassword = config.adminPassword === "changeme";
config.wordpress = loadWordPressConfig(process.env, config.dataDir);
validateConfig(config);
validateWordPressConfig(config.wordpress);

function loadWordPressConfig(env, dataDir) {
  const names = [
    "DOKPLOY_URL",
    "DOKPLOY_API_KEY",
    "DOKPLOY_ENVIRONMENT_ID",
    "MARIADB_HOST",
    "MARIADB_ROOT_PASSWORD",
    "WP_HOST_DIR"
  ];
  const value = (name) => String(env[name] || "").trim();
  const present = names.filter((name) => value(name));

  return {
    enabled: present.length === names.length,
    missing: present.length > 0 && present.length < names.length
      ? names.filter((name) => !value(name))
      : [],
    dokployUrl: value("DOKPLOY_URL").replace(/\/+$/, ""),
    dokployApiKey: value("DOKPLOY_API_KEY"),
    dokployEnvironmentId: value("DOKPLOY_ENVIRONMENT_ID"),
    dokployServerId: value("DOKPLOY_SERVER_ID"),
    network: value("DOKPLOY_NETWORK") || "dokploy-network",
    dbHost: value("MARIADB_HOST"),
    dbPort: parsePositiveInteger(value("MARIADB_PORT") || "3306", "MARIADB_PORT"),
    dbRootUser: value("MARIADB_ROOT_USER") || "root",
    dbRootPassword: value("MARIADB_ROOT_PASSWORD"),
    hostDir: value("WP_HOST_DIR").replace(/\/+$/, ""),
    filesDir: path.resolve(value("WP_FILES_DIR") || path.join(dataDir, "wp")),
    fileUid: 33,
    fileGid: 33,
    phpVersions: ["8.1", "8.2", "8.3", "8.4"],
    defaultPhpVersion: "8.3"
  };
}

function validateWordPressConfig(value) {
  if (value.missing.length) {
    throw new Error(`WordPress hosting is partly configured. Also set: ${value.missing.join(", ")}.`);
  }
  if (!value.enabled) return;

  if (!/^https?:\/\/[^/\s]+/i.test(value.dokployUrl)) {
    throw new Error("DOKPLOY_URL must start with http:// or https://.");
  }
  if (!path.posix.isAbsolute(value.hostDir) || value.hostDir === "/") {
    throw new Error("WP_HOST_DIR must be an absolute folder path on the Docker host, such as /srv/demo-deploy/wp.");
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(value.network)) {
    throw new Error("DOKPLOY_NETWORK may contain only letters, numbers, dots, dashes, and underscores.");
  }
}

function normalizeDomain(value) {
  return value
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "")
    .toLowerCase();
}

function parsePositiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

function validateConfig(value) {
  if (!value.adminUser) {
    throw new Error("ADMIN_USER cannot be empty.");
  }
  if (!["http", "https"].includes(value.publicProtocol)) {
    throw new Error("PUBLIC_PROTOCOL must be http or https.");
  }
  if (value.port > 65535) {
    throw new Error("PORT must be 65535 or lower.");
  }
  if (value.maxUploadMb > 1024) {
    throw new Error("MAX_UPLOAD_MB must be 1024 or lower.");
  }
  if (!isValidBaseDomain(value.baseDomain)) {
    throw new Error("BASE_DOMAIN must be localhost or a valid domain name.");
  }

  if (value.baseDomain !== "localhost") {
    if (value.adminPassword.length < 12 || value.adminPassword === "change-this-password") {
      throw new Error("Set ADMIN_PASSWORD to at least 12 characters before public deployment.");
    }
    if (
      value.sessionSecret.length < 32
      || value.sessionSecret === "replace-this-secret-before-running-in-production"
      || value.sessionSecret === "change-this-secret"
    ) {
      throw new Error("Set SESSION_SECRET to a random value of at least 32 characters.");
    }
  }
}

function isValidBaseDomain(value) {
  if (value === "localhost") return true;
  if (value.length > 253 || !value.includes(".")) return false;
  return value.split(".").every((label) =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
  );
}

module.exports = {
  config,
  isValidBaseDomain,
  loadWordPressConfig,
  normalizeDomain,
  parsePositiveInteger,
  validateConfig,
  validateWordPressConfig
};
