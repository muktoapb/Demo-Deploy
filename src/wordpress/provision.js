const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { config } = require("../config");
const { findSite, removeSite, siteUrl, updateSiteFields, upsertSite } = require("../storage");
const { validateSlug } = require("../deploy");
const { createDokployClient } = require("./dokploy");
const { createDatabaseManager } = require("./database");
const {
  appName,
  assertPhpVersion,
  buildComposeFile,
  containerHost,
  withPhpVersion
} = require("./compose");

const READY_TIMEOUT_MS = 4 * 60 * 1000;
const READY_POLL_MS = 4000;

function siteFilesDir(slug) {
  if (!validateSlug(slug)) throw new Error("Invalid site.");
  return path.join(config.wordpress.filesDir, slug);
}

function validateAdmin({ adminUser, adminEmail, adminPassword }) {
  if (!/^[A-Za-z0-9._@-]{1,60}$/.test(String(adminUser || ""))) {
    throw new Error("WordPress username may use letters, numbers, dots, dashes, underscores, and @.");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(adminEmail || ""))) {
    throw new Error("Enter a valid WordPress admin email.");
  }
  if (String(adminPassword || "").length < 12) {
    throw new Error("WordPress admin password must be at least 12 characters.");
  }
}

function createWordPressService({
  dokploy = createDokployClient(),
  database = createDatabaseManager(),
  request = httpRequest,
  readyTimeoutMs = READY_TIMEOUT_MS,
  readyPollMs = READY_POLL_MS,
  chown = defaultChown
} = {}) {
  const running = new Set();

  function requireEnabled() {
    if (!config.wordpress.enabled) {
      throw new Error("WordPress hosting is not configured on this server.");
    }
  }

  async function create({
    slug,
    title,
    group,
    phpVersion,
    adminUser,
    adminEmail,
    adminPassword,
    passwordProtected = false,
    sitePassword = ""
  }) {
    requireEnabled();
    if (!validateSlug(slug)) {
      throw new Error("Use a subdomain with letters, numbers, and dashes only.");
    }
    if (await findSite(slug)) {
      throw new Error("That subdomain already exists.");
    }
    assertPhpVersion(phpVersion);
    validateAdmin({ adminUser, adminEmail, adminPassword });
    if (passwordProtected && String(sitePassword).length < 8) {
      throw new Error("Site password must be at least 8 characters.");
    }

    const site = await upsertSite({
      slug,
      title: title || slug,
      group,
      spaFallback: false,
      passwordProtected: Boolean(passwordProtected),
      sitePassword,
      type: "wordpress",
      deployedAt: new Date().toISOString(),
      wordpress: {
        phpVersion: String(phpVersion),
        composeId: null,
        status: "provisioning",
        error: "",
        installed: false,
        adminUser,
        adminEmail,
        upstream: containerHost(slug)
      }
    });

    startProvisioning(slug, { adminUser, adminEmail, adminPassword });
    return site;
  }

  // Runs in the background so the dashboard can respond immediately.
  function startProvisioning(slug, admin) {
    if (running.has(slug)) return null;
    running.add(slug);
    const task = provision(slug, admin)
      .catch(async (error) => {
        await setWordPress(slug, { status: "failed", error: error.message || "Setup failed." })
          .catch(() => {});
      })
      .finally(() => running.delete(slug));
    return task;
  }

  async function provision(slug, admin) {
    const site = await findSite(slug);
    if (!site || site.type !== "wordpress") throw new Error("Site not found.");
    const wp = site.wordpress;

    await setWordPress(slug, { status: "provisioning", error: "" });

    const db = await database.create(slug);

    const filesDir = siteFilesDir(slug);
    await fs.mkdir(filesDir, { recursive: true });
    await chown(filesDir);

    const composeFile = buildComposeFile({
      slug,
      phpVersion: wp.phpVersion,
      publicUrl: siteUrl(slug),
      db
    });

    let composeId = wp.composeId;
    if (composeId) {
      await dokploy.updateComposeFile(composeId, composeFile);
    } else {
      composeId = await dokploy.createCompose({
        name: `WordPress: ${site.title || slug}`.slice(0, 100),
        appName: appName(slug),
        description: `Managed by Demo Deploy (${slug})`,
        composeFile
      });
      await setWordPress(slug, { composeId });
    }

    await dokploy.deploy(composeId);
    await setWordPress(slug, { status: "starting" });

    const state = await waitForReady(slug);
    if (state !== "installed") {
      await install(slug, admin);
    }

    await setWordPress(slug, { status: "running", installed: true, error: "" });
  }

  async function waitForReady(slug) {
    const deadline = Date.now() + readyTimeoutMs;
    let lastProblem = "container did not answer";

    while (Date.now() < deadline) {
      try {
        const response = await request(slug, { method: "GET", path: "/wp-admin/install.php" });
        if (response.status === 200 && /Already Installed/i.test(response.body)) return "installed";
        if (response.status === 200 && /weblog_title|install\.php\?step=|language-continue/i.test(response.body)) {
          return "ready";
        }
        lastProblem = /database connection/i.test(response.body)
          ? "WordPress cannot connect to MariaDB"
          : `install page answered HTTP ${response.status}`;
      } catch (error) {
        lastProblem = error.message;
      }
      await delay(readyPollMs);
    }

    throw new Error(`WordPress did not start in time (${lastProblem}). Check the app logs in Dokploy, then retry.`);
  }

  async function install(slug, admin) {
    validateAdmin(admin);
    const site = await findSite(slug);
    const body = new URLSearchParams({
      weblog_title: site?.title || slug,
      user_name: admin.adminUser,
      admin_password: admin.adminPassword,
      admin_password2: admin.adminPassword,
      pw_weak: "on",
      admin_email: admin.adminEmail,
      blog_public: "0",
      language: "",
      Submit: "Install WordPress"
    }).toString();

    const response = await request(slug, {
      method: "POST",
      path: "/wp-admin/install.php?step=2",
      body,
      headers: { "content-type": "application/x-www-form-urlencoded" }
    });

    if (response.status !== 200 || !/wp-login\.php|Success!/i.test(response.body)) {
      const reason = (response.body.match(/<p class="message">([\s\S]*?)<\/p>/i)?.[1] || "")
        .replace(/<[^>]+>/g, "")
        .trim();
      throw new Error(`WordPress install failed${reason ? `: ${reason}` : ` (HTTP ${response.status})`}.`);
    }
  }

  async function retry(slug, { adminPassword }) {
    requireEnabled();
    const site = await requireWordPressSite(slug);
    if (running.has(slug)) throw new Error("Setup is already running for this site.");

    const admin = {
      adminUser: site.wordpress.adminUser,
      adminEmail: site.wordpress.adminEmail,
      adminPassword
    };
    if (!site.wordpress.installed) validateAdmin(admin);
    startProvisioning(slug, admin);
  }

  async function changePhpVersion(slug, phpVersion) {
    requireEnabled();
    const site = await requireWordPressSite(slug);
    const version = assertPhpVersion(phpVersion);
    if (!site.wordpress.composeId) throw new Error("This site has not been created in Dokploy yet. Retry setup first.");
    if (site.wordpress.phpVersion === version) return site;

    const compose = await dokploy.getCompose(site.wordpress.composeId);
    const composeFile = withPhpVersion(String(compose?.composeFile || ""), version);
    await dokploy.updateComposeFile(site.wordpress.composeId, composeFile);
    await dokploy.redeploy(site.wordpress.composeId);
    return setWordPress(slug, { phpVersion: version });
  }

  async function remove(slug) {
    requireEnabled();
    const site = await requireWordPressSite(slug);
    if (running.has(slug)) throw new Error("Wait for setup to finish before deleting this site.");

    if (site.wordpress.composeId) {
      try {
        await dokploy.remove(site.wordpress.composeId);
      } catch (error) {
        if (!/\(404\)/.test(error.message)) throw error;
      }
    }
    await database.drop(slug);
    await fs.rm(siteFilesDir(slug), { recursive: true, force: true });
    await removeSite(slug);
  }

  async function requireWordPressSite(slug) {
    const site = await findSite(slug);
    if (!site || site.type !== "wordpress") throw new Error("WordPress site not found.");
    return site;
  }

  async function setWordPress(slug, patch) {
    try {
      return await updateSiteFields(slug, (site) => ({ wordpress: { ...site.wordpress, ...patch } }));
    } catch (error) {
      if (/Site not found/.test(error.message)) return null;
      throw error;
    }
  }

  return {
    changePhpVersion,
    create,
    isRunning: (slug) => running.has(slug),
    remove,
    retry,
    // exposed for tests
    _startProvisioning: startProvisioning
  };
}

function httpRequest(slug, { method, path: requestPath, body = "", headers = {} }) {
  const publicUrl = new URL(siteUrl(slug));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: containerHost(slug),
      port: 80,
      method,
      path: requestPath,
      headers: {
        host: publicUrl.host,
        "x-forwarded-proto": publicUrl.protocol.replace(":", ""),
        "x-forwarded-host": publicUrl.host,
        ...(body ? { "content-length": Buffer.byteLength(body) } : {}),
        ...headers
      },
      timeout: 30000
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8")
      }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    req.end(body || undefined);
  });
}

async function defaultChown(target) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  await fs.chown(target, config.wordpress.fileUid, config.wordpress.fileGid);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let defaultService;
function wordpressService() {
  defaultService ||= createWordPressService();
  return defaultService;
}

module.exports = {
  createWordPressService,
  siteFilesDir,
  validateAdmin,
  wordpressService
};
