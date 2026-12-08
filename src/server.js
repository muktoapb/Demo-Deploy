const fs = require("node:fs/promises");
const express = require("express");
const multer = require("multer");
const { config } = require("./config");
const {
  changeAdminPassword,
  clearLoginCookie,
  createCsrfToken,
  needsPasswordChange,
  requireAuth,
  requireCsrf,
  setLoginCookie,
  verifyAdminCredentials
} = require("./auth");
const { createSiteArchive, deploySite, makeSlug } = require("./deploy");
const {
  dashboardPage,
  fileEditorPage,
  filesPage,
  loginPage,
  newSitePage,
  settingsPage,
  sitesPage
} = require("./pages");
const {
  ensureStorage,
  findSite,
  isWordPressSite,
  loadSites,
  removeSite,
  siteUrl,
  updateSiteFields,
  updateSiteMetadata
} = require("./storage");
const { serveSite } = require("./sites");
const { wordpressService } = require("./wordpress/provision");
const siteFiles = require("./wordpress/files");

const app = express();

app.set("trust proxy", true);

// Site subdomains must keep their raw request body so it can be streamed to WordPress.
// Only the dashboard and the visitor-password unlock form need parsed form data.
const parseForm = express.urlencoded({ extended: false, limit: "5mb" });
app.use((req, res, next) => {
  const subdomain = getSubdomain(req);
  if (subdomain && subdomain !== "admin" && req.path !== "/__demo-deploy/unlock") {
    next();
    return;
  }
  parseForm(req, res, next);
});

const upload = multer({
  dest: config.tmpDir,
  preservePath: true,
  limits: {
    fileSize: config.maxUploadBytes,
    files: 5000
  }
});

app.use(async (req, res, next) => {
  const subdomain = getSubdomain(req);
  if (subdomain && subdomain !== "admin") {
    try {
      await serveSite(req, res, subdomain);
    } catch (error) {
      next(error);
    }
    return;
  }
  next();
});

app.use((req, res, next) => {
  res.setHeader("Content-Security-Policy", [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "frame-src http: https:",
    "img-src 'self' data:",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self'"
  ].join("; "));
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  next();
});

app.use("/assets", express.static(`${config.rootDir}/public`, { immutable: false }));

app.get("/healthz", (req, res) => {
  res.json({ status: "ok" });
});

app.get("/login", (req, res) => {
  sendAdminPage(res, loginPage());
});

app.post("/login", async (req, res, next) => {
  try {
    if (!(await verifyAdminCredentials(req.body.username, req.body.password))) {
      res.status(401);
      sendAdminPage(res, loginPage({ error: "Invalid username or password." }));
      return;
    }

    setLoginCookie(res);
    res.redirect("/");
  } catch (error) {
    next(error);
  }
});

app.use(requireAuth);
app.use((req, res, next) => {
  if (req.is("multipart/form-data")) {
    next();
    return;
  }
  requireCsrf(req, res, next);
});

app.post("/logout", (req, res) => {
  clearLoginCookie(res);
  res.redirect("/login");
});

app.get("/", async (req, res, next) => {
  try {
    sendAdminPage(res, dashboardPage(await adminPageData(req)));
  } catch (error) {
    next(error);
  }
});

app.get("/sites", async (req, res, next) => {
  try {
    sendAdminPage(res, sitesPage(await adminPageData(req)));
  } catch (error) {
    next(error);
  }
});

app.get("/sites/new", async (req, res, next) => {
  try {
    sendAdminPage(res, newSitePage(await adminPageData(req)));
  } catch (error) {
    next(error);
  }
});

app.get("/settings", async (req, res, next) => {
  try {
    sendAdminPage(res, settingsPage(await adminPageData(req)));
  } catch (error) {
    next(error);
  }
});

app.get("/sites/:slug/download", async (req, res, next) => {
  try {
    const site = await findSite(req.params.slug);
    if (!site) {
      res.status(404).send("Not found");
      return;
    }
    if (isWordPressSite(site)) {
      res.redirect(`/sites/${encodeURIComponent(site.slug)}/files/download`);
      return;
    }

    const archive = await createSiteArchive(site.slug);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${site.slug}.zip"`);
    res.setHeader("Cache-Control", "no-store");
    archive.on("error", next);
    archive.pipe(res);
  } catch (error) {
    next(error);
  }
});

app.post("/sites", upload.any(), requireCsrf, async (req, res) => {
  await withUploadedFiles(req.files, res, "/sites/new", async () => {
    const title = req.body.title?.trim() || "Untitled site";
    const slug = makeSlug(req.body.slug || title);
    await deploySite({
      slug,
      title,
      group: req.body.group,
      files: req.files,
      spaFallback: req.body.spaFallback === "1",
      passwordProtected: req.body.passwordProtected === "1",
      sitePassword: req.body.sitePassword
    });
    res.redirect(`/sites?ok=${encodeURIComponent(`${slug} is live.`)}`);
  });
});

app.post("/sites/:slug/redeploy", upload.any(), requireCsrf, async (req, res) => {
  await withUploadedFiles(req.files, res, "/sites", async () => {
    const sites = await loadSites();
    const site = sites.find((item) => item.slug === req.params.slug);
    if (!site) throw new Error("Site not found.");
    if (isWordPressSite(site)) throw new Error("WordPress sites are updated with the file manager or WP Admin.");

    await deploySite({
      slug: site.slug,
      title: site.title,
      group: site.group,
      files: req.files,
      spaFallback: req.body.spaFallback === "1",
      replaceExisting: true
    });
    res.redirect(`/sites?ok=${encodeURIComponent(`${site.slug} was updated.`)}`);
  });
});

app.post("/sites/:slug/settings", async (req, res) => {
  try {
    await updateSiteMetadata(req.params.slug, {
      title: req.body.title,
      group: req.body.group,
      spaFallback: req.body.spaFallback === "1",
      paused: req.body.active !== "1",
      passwordProtected: req.body.passwordProtected === "1",
      sitePassword: req.body.sitePassword
    });
    res.redirect(`/sites?ok=${encodeURIComponent(`${req.params.slug} settings saved.`)}`);
  } catch (error) {
    res.redirect(`/sites?error=${encodeURIComponent(error.message || "Settings update failed.")}`);
  }
});

app.post("/settings/password", async (req, res, next) => {
  try {
    await changeAdminPassword({
      currentPassword: req.body.currentPassword,
      newPassword: req.body.newPassword,
      confirmPassword: req.body.confirmPassword
    });
    setLoginCookie(res);
    res.redirect(`/settings?ok=${encodeURIComponent("Password changed.")}`);
  } catch (error) {
    res.redirect(`/settings?error=${encodeURIComponent(error.message || "Password change failed.")}`);
  }
});

// ---- WordPress file manager ----

async function requireWordPressSite(slug) {
  const site = await findSite(slug);
  if (!isWordPressSite(site)) throw new Error("WordPress site not found.");
  return site;
}

function filesUrl(slug, dir = "", query = {}) {
  const params = new URLSearchParams();
  if (dir) params.set("path", dir);
  for (const [key, value] of Object.entries(query)) params.set(key, value);
  const search = params.toString();
  return `/sites/${encodeURIComponent(slug)}/files${search ? `?${search}` : ""}`;
}

function parentDir(relPath) {
  const clean = siteFiles.cleanRelativePath(relPath);
  return clean.includes("/") ? clean.slice(0, clean.lastIndexOf("/")) : "";
}

function safeParentDir(relPath) {
  try {
    return parentDir(relPath);
  } catch {
    return "";
  }
}

app.get("/sites/:slug/files", async (req, res) => {
  try {
    const site = await requireWordPressSite(req.params.slug);
    let listing;
    try {
      listing = await siteFiles.list(site.slug, req.query.path);
    } catch (error) {
      if (req.query.path) {
        res.redirect(filesUrl(site.slug, "", { error: error.message }));
        return;
      }
      throw error;
    }
    sendAdminPage(res, filesPage({ ...(await adminPageData(req)), site, listing }));
  } catch (error) {
    res.redirect(`/sites?error=${encodeURIComponent(error.message || "Could not open files.")}`);
  }
});

app.get("/sites/:slug/files/edit", async (req, res) => {
  try {
    const site = await requireWordPressSite(req.params.slug);
    try {
      const file = await siteFiles.readText(site.slug, req.query.path);
      sendAdminPage(res, fileEditorPage({ ...(await adminPageData(req)), site, file }));
    } catch (error) {
      res.redirect(filesUrl(site.slug, safeParentDir(req.query.path), { error: error.message }));
    }
  } catch (error) {
    res.redirect(`/sites?error=${encodeURIComponent(error.message)}`);
  }
});

app.get("/sites/:slug/files/download", async (req, res, next) => {
  try {
    const site = await requireWordPressSite(req.params.slug);
    const result = await siteFiles.download(site.slug, req.query.path || "");
    res.setHeader("Cache-Control", "no-store");
    if (result.type === "file") {
      res.download(result.abs, result.name, { dotfiles: "allow" });
      return;
    }
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${result.name.replace(/[^A-Za-z0-9._-]/g, "_")}"`);
    result.stream.on("error", next);
    result.stream.pipe(res);
  } catch (error) {
    res.redirect(filesUrl(req.params.slug, safeParentDir(req.query.path), { error: error.message }));
  }
});

app.post("/sites/:slug/files/save", async (req, res) => {
  const dir = safeParentDir(req.body.path);
  try {
    const site = await requireWordPressSite(req.params.slug);
    await siteFiles.writeText(site.slug, req.body.path, req.body.content);
    res.redirect(filesUrl(site.slug, dir, { ok: `${String(req.body.path).split("/").pop()} saved.` }));
  } catch (error) {
    res.redirect(filesUrl(req.params.slug, dir, { error: error.message }));
  }
});

app.post("/sites/:slug/files/create", async (req, res) => {
  const dir = String(req.body.path || "");
  try {
    const site = await requireWordPressSite(req.params.slug);
    if (req.body.kind === "file") {
      await siteFiles.createFile(site.slug, dir, req.body.name);
    } else {
      await siteFiles.createFolder(site.slug, dir, req.body.name);
    }
    res.redirect(filesUrl(site.slug, dir, { ok: `${String(req.body.name).trim()} created.` }));
  } catch (error) {
    res.redirect(filesUrl(req.params.slug, dir, { error: error.message }));
  }
});

app.post("/sites/:slug/files/rename", async (req, res) => {
  const dir = safeParentDir(req.body.path);
  try {
    const site = await requireWordPressSite(req.params.slug);
    await siteFiles.rename(site.slug, req.body.path, req.body.name);
    res.redirect(filesUrl(site.slug, dir, { ok: "Renamed." }));
  } catch (error) {
    res.redirect(filesUrl(req.params.slug, dir, { error: error.message }));
  }
});

app.post("/sites/:slug/files/delete", async (req, res) => {
  const dir = safeParentDir(req.body.path);
  try {
    const site = await requireWordPressSite(req.params.slug);
    await siteFiles.remove(site.slug, req.body.path);
    res.redirect(filesUrl(site.slug, dir, { ok: `${String(req.body.path).split("/").pop()} deleted.` }));
  } catch (error) {
    res.redirect(filesUrl(req.params.slug, dir, { error: error.message }));
  }
});

app.post("/sites/:slug/files/upload", upload.any(), requireCsrf, async (req, res) => {
  const dir = String(req.body.path || "");
  await withUploadedFiles(req.files, res, filesUrl(req.params.slug, dir), async () => {
    const site = await requireWordPressSite(req.params.slug);
    const count = await siteFiles.upload(site.slug, dir, req.files, { extract: req.body.extract === "1" });
    res.redirect(filesUrl(site.slug, dir, { ok: `${count} ${count === 1 ? "file" : "files"} uploaded.` }));
  });
});

app.post("/sites/wordpress", async (req, res) => {
  try {
    const title = req.body.title?.trim() || "Untitled site";
    const slug = makeSlug(req.body.slug || title);
    await wordpressService().create({
      slug,
      title,
      group: req.body.group,
      phpVersion: req.body.phpVersion,
      adminUser: String(req.body.adminUser || "").trim(),
      adminEmail: String(req.body.adminEmail || "").trim(),
      adminPassword: String(req.body.adminPassword || ""),
      passwordProtected: req.body.passwordProtected === "1",
      sitePassword: req.body.sitePassword
    });
    res.redirect(`/sites?ok=${encodeURIComponent(`${slug} is being set up. This takes about a minute.`)}`);
  } catch (error) {
    res.redirect(`/sites/new?type=wordpress&error=${encodeURIComponent(error.message || "WordPress setup failed.")}`);
  }
});

app.post("/sites/:slug/php", async (req, res) => {
  try {
    await wordpressService().changePhpVersion(req.params.slug, req.body.phpVersion);
    res.redirect(`/sites?ok=${encodeURIComponent(`${req.params.slug} is restarting with PHP ${req.body.phpVersion}.`)}`);
  } catch (error) {
    res.redirect(`/sites?error=${encodeURIComponent(error.message || "PHP version change failed.")}`);
  }
});

app.post("/sites/:slug/retry", async (req, res) => {
  try {
    await wordpressService().retry(req.params.slug, {
      adminPassword: String(req.body.adminPassword || "")
    });
    res.redirect(`/sites?ok=${encodeURIComponent(`Retrying setup for ${req.params.slug}.`)}`);
  } catch (error) {
    res.redirect(`/sites?error=${encodeURIComponent(error.message || "Retry failed.")}`);
  }
});

app.post("/sites/:slug/delete", async (req, res, next) => {
  try {
    const site = await findSite(req.params.slug);
    if (isWordPressSite(site)) {
      if (req.body.confirmSlug !== site.slug) {
        throw new Error(`Type ${site.slug} to confirm deleting this WordPress site.`);
      }
      await wordpressService().remove(site.slug);
    } else {
      await removeSite(req.params.slug);
    }
    res.redirect(`/sites?ok=${encodeURIComponent(`${req.params.slug} was deleted.`)}`);
  } catch (error) {
    if (error.status === 403) {
      next(error);
      return;
    }
    res.redirect(`/sites?error=${encodeURIComponent(error.message || "Delete failed.")}`);
  }
});

app.use((req, res) => {
  res.status(404).send("Not found");
});

app.use(async (error, req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  await cleanupUploads(req.files || []);

  const message = error instanceof multer.MulterError
    ? uploadErrorMessage(error)
    : error.message || "Something went wrong.";

  if (error.status === 403) {
    res.status(403).send(message);
    return;
  }

  res.redirect(`${errorRedirectPath(req)}?error=${encodeURIComponent(message)}`);
});

async function withUploadedFiles(files, res, errorPath, callback) {
  try {
    await callback();
  } catch (error) {
    const separator = errorPath.includes("?") ? "&" : "?";
    res.redirect(`${errorPath}${separator}error=${encodeURIComponent(error.message || "Deployment failed.")}`);
  } finally {
    await cleanupUploads(files || []);
  }
}

async function adminPageData(req) {
  const sites = await loadSites();
  return {
    sites,
    message: req.query.ok,
    error: req.query.error,
    needsPasswordChange: await needsPasswordChange(),
    adminUser: config.adminUser,
    baseDomain: config.baseDomain,
    maxUploadMb: config.maxUploadMb,
    siteType: req.query.type === "wordpress" ? "wordpress" : "static",
    wordpressEnabled: config.wordpress.enabled,
    phpVersions: config.wordpress.phpVersions,
    defaultPhpVersion: config.wordpress.defaultPhpVersion,
    csrfToken: createCsrfToken(req),
    siteUrl: (slug) => siteUrl(slug, req)
  };
}

function sendAdminPage(res, html) {
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(html);
}

function errorRedirectPath(req) {
  if (req.path === "/sites") return "/sites/new";
  if (req.path.startsWith("/settings")) return "/settings";
  if (req.path.startsWith("/sites/")) return "/sites";
  return "/";
}

async function cleanupUploads(files) {
  await Promise.allSettled(files.map((file) => fs.rm(file.path, { force: true })));
}

function uploadErrorMessage(error) {
  if (error.code === "LIMIT_FILE_SIZE") {
    return `Uploads are limited to ${config.maxUploadMb} MB per file.`;
  }
  if (error.code === "LIMIT_FILE_COUNT") {
    return "Too many files in this upload.";
  }
  return error.message;
}

function getSubdomain(req) {
  const host = String(req.headers.host || "")
    .split(":")[0]
    .toLowerCase();
  const base = config.baseDomain;

  if (!host || host === base) return "";
  if (host.endsWith(`.${base}`)) {
    return host.slice(0, -(base.length + 1));
  }
  return "";
}

// Setup runs in the background, so a restart can interrupt it. Mark those sites so they can be retried.
async function markInterruptedWordPressSetups() {
  const sites = await loadSites();
  for (const site of sites) {
    if (isWordPressSite(site) && ["provisioning", "starting"].includes(site.wordpress?.status)) {
      await updateSiteFields(site.slug, {
        wordpress: {
          ...site.wordpress,
          status: "failed",
          error: "Setup was interrupted by a restart. Retry setup."
        }
      });
    }
  }
}

async function start() {
  await ensureStorage();
  await markInterruptedWordPressSetups();
  app.listen(config.port, () => {
    console.log(`Demo Deploy listening on http://localhost:${config.port}`);
  });
}

if (require.main === module) {
  start().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { app, getSubdomain };
