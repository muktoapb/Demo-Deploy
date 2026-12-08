const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), "demo-deploy-wp-"));
process.env.DATA_DIR = path.join(tmpRoot, "data");
process.env.WP_FILES_DIR = path.join(tmpRoot, "wp");
process.env.DOKPLOY_URL = "https://dokploy.example.com";
process.env.DOKPLOY_API_KEY = "test-key";
process.env.DOKPLOY_ENVIRONMENT_ID = "env-1";
process.env.MARIADB_HOST = "shared-mariadb";
process.env.MARIADB_ROOT_PASSWORD = "root-secret";
process.env.WP_HOST_DIR = "/srv/demo-deploy/wp";

const { config, loadWordPressConfig, validateWordPressConfig } = require("../src/config");
const { buildComposeFile, withPhpVersion } = require("../src/wordpress/compose");
const { databaseNames } = require("../src/wordpress/database");
const { createWordPressService } = require("../src/wordpress/provision");
const { proxyToWordPress } = require("../src/wordpress/proxy");
const files = require("../src/wordpress/files");
const { findSite, upsertSite } = require("../src/storage");

test("WordPress config is all-or-nothing and validated", () => {
  assert.equal(config.wordpress.enabled, true);
  assert.equal(loadWordPressConfig({}, "/data").enabled, false);

  const partial = loadWordPressConfig({ DOKPLOY_URL: "https://x.example.com" }, "/data");
  assert.throws(() => validateWordPressConfig(partial), /DOKPLOY_API_KEY/);

  const relative = loadWordPressConfig({
    DOKPLOY_URL: "https://x.example.com",
    DOKPLOY_API_KEY: "k",
    DOKPLOY_ENVIRONMENT_ID: "e",
    MARIADB_HOST: "db",
    MARIADB_ROOT_PASSWORD: "p",
    WP_HOST_DIR: "relative/wp"
  }, "/data");
  assert.throws(() => validateWordPressConfig(relative), /WP_HOST_DIR/);
});

test("compose file pins the PHP image, escapes $ and mounts the site folder", () => {
  const composeFile = buildComposeFile({
    slug: "acme",
    phpVersion: "8.2",
    publicUrl: "https://acme.demos.example.com",
    db: { database: "wp_acme", user: "wp_acme", password: "pw" }
  });

  assert.match(composeFile, /"image": "wordpress:php8\.2-apache"/);
  assert.match(composeFile, /\$\$_SERVER\['HTTP_X_FORWARDED_PROTO'\]/);
  assert.doesNotMatch(composeFile, /[^$]\$_SERVER/);
  assert.match(composeFile, /\/srv\/demo-deploy\/wp\/acme:\/var\/www\/html/);
  assert.match(composeFile, /"dd-wp-acme"/);
  assert.match(withPhpVersion(composeFile, "8.4"), /"image": "wordpress:php8\.4-apache"/);
  assert.throws(() => withPhpVersion(composeFile, "5.6"), /PHP version/);
  assert.throws(() => withPhpVersion("services: {}", "8.3"), /edited by hand/);
});

test("database names are safe and unique per site", () => {
  const a = databaseNames("my-site");
  const b = databaseNames("my_site");
  assert.match(a.database, /^[a-z0-9_]{1,64}$/);
  assert.notEqual(a.database, b.database);
  assert.ok(databaseNames("a".repeat(63)).database.length <= 64);
});

test("one-click provisioning creates DB, compose app, installs, switches PHP, and deletes", async () => {
  const calls = [];
  let storedCompose = "";
  let installed = false;

  const dokploy = {
    async createCompose({ composeFile }) {
      calls.push("createCompose");
      storedCompose = composeFile;
      return "compose-1";
    },
    async updateComposeFile(id, composeFile) {
      calls.push(`update:${id}`);
      storedCompose = composeFile;
    },
    async getCompose() {
      return { composeFile: storedCompose };
    },
    async deploy(id) { calls.push(`deploy:${id}`); },
    async redeploy(id) { calls.push(`redeploy:${id}`); },
    async remove(id) { calls.push(`remove:${id}`); }
  };
  const database = {
    async create(slug) {
      calls.push(`db.create:${slug}`);
      return { database: "wp_shop", user: "wp_shop", password: "generated-pw" };
    },
    async drop(slug) { calls.push(`db.drop:${slug}`); }
  };
  const request = async (slug, { method, body }) => {
    if (method === "POST") {
      const form = new URLSearchParams(body);
      assert.equal(form.get("user_name"), "owner");
      assert.equal(form.get("blog_public"), "0");
      installed = true;
      return { status: 200, body: "<h1>Success!</h1><a href='wp-login.php'>Log in</a>" };
    }
    return { status: 200, body: installed ? "Already Installed" : "<input name='weblog_title'>" };
  };

  const service = createWordPressService({
    dokploy,
    database,
    request,
    readyPollMs: 1,
    chown: async () => {}
  });

  await service.create({
    slug: "shop",
    title: "Shop",
    group: "",
    phpVersion: "8.3",
    adminUser: "owner",
    adminEmail: "owner@example.com",
    adminPassword: "a-long-admin-password"
  });
  await waitFor(() => !service.isRunning("shop"));

  let site = await findSite("shop");
  assert.equal(site.type, "wordpress");
  assert.equal(site.wordpress.status, "running", site.wordpress.error);
  assert.equal(site.wordpress.installed, true);
  assert.equal(site.wordpress.composeId, "compose-1");
  assert.equal(JSON.stringify(site).includes("a-long-admin-password"), false);
  assert.match(storedCompose, /generated-pw/);
  assert.deepEqual(calls.slice(0, 3), ["db.create:shop", "createCompose", "deploy:compose-1"]);
  assert.ok(fsSync.existsSync(path.join(process.env.WP_FILES_DIR, "shop")));

  await service.changePhpVersion("shop", "8.4");
  site = await findSite("shop");
  assert.equal(site.wordpress.phpVersion, "8.4");
  assert.match(storedCompose, /wordpress:php8\.4-apache/);
  assert.ok(calls.includes("redeploy:compose-1"));

  await service.remove("shop");
  assert.equal(await findSite("shop"), null);
  assert.ok(calls.includes("remove:compose-1"));
  assert.ok(calls.includes("db.drop:shop"));
  assert.equal(fsSync.existsSync(path.join(process.env.WP_FILES_DIR, "shop")), false);
});

test("failed setup is recorded and the admin password is required to retry", async () => {
  const service = createWordPressService({
    dokploy: { async createCompose() { throw new Error("Dokploy compose.create failed (401): bad key"); } },
    database: { async create() { return { database: "d", user: "u", password: "p" }; } },
    request: async () => ({ status: 200, body: "" }),
    readyPollMs: 1,
    chown: async () => {}
  });

  await service.create({
    slug: "broken",
    title: "Broken",
    phpVersion: "8.3",
    adminUser: "owner",
    adminEmail: "owner@example.com",
    adminPassword: "a-long-admin-password"
  });
  await waitFor(() => !service.isRunning("broken"));

  const site = await findSite("broken");
  assert.equal(site.wordpress.status, "failed");
  assert.match(site.wordpress.error, /bad key/);
  await assert.rejects(service.retry("broken", { adminPassword: "short" }), /12 characters/);
});

test("create rejects bad input before touching Dokploy", async () => {
  const service = createWordPressService({ dokploy: {}, database: {}, chown: async () => {} });
  const valid = {
    slug: "valid-site",
    phpVersion: "8.3",
    adminUser: "owner",
    adminEmail: "owner@example.com",
    adminPassword: "a-long-admin-password"
  };
  await assert.rejects(service.create({ ...valid, phpVersion: "7.4" }), /PHP version/);
  await assert.rejects(service.create({ ...valid, adminPassword: "short" }), /12 characters/);
  await assert.rejects(service.create({ ...valid, adminEmail: "nope" }), /email/);
  await assert.rejects(service.create({ ...valid, slug: "admin" }), /subdomain/);
  assert.equal(await findSite("valid-site"), null);
});

test("file manager stays inside the site folder", async () => {
  const root = path.join(process.env.WP_FILES_DIR, "files-demo");
  const outside = path.join(tmpRoot, "outside");
  await fs.mkdir(path.join(root, "wp-content"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, "secret.txt"), "secret");
  await fs.writeFile(path.join(root, "index.php"), "<?php echo 1;");
  await fs.symlink(outside, path.join(root, "escape"));

  const listing = await files.list("files-demo");
  assert.deepEqual(listing.items.map((item) => item.name), ["wp-content", "escape", "index.php"]);
  assert.equal(listing.items.find((item) => item.name === "escape").type, "symlink");

  await files.writeText("files-demo", "index.php", "<?php echo 2;");
  assert.equal((await files.readText("files-demo", "index.php")).content, "<?php echo 2;");

  await assert.rejects(files.list("files-demo", "../"), /Invalid path/);
  await assert.rejects(files.readText("files-demo", "escape/secret.txt"), /outside this site/);
  await assert.rejects(files.list("files-demo", "escape"), /outside this site/);
  await assert.rejects(files.createFolder("files-demo", "", "a/b"), /without slashes/);

  await files.createFolder("files-demo", "wp-content", "uploads");
  await files.createFile("files-demo", "wp-content/uploads", "note.txt");
  await files.rename("files-demo", "wp-content/uploads/note.txt", "renamed.txt");
  assert.ok(fsSync.existsSync(path.join(root, "wp-content/uploads/renamed.txt")));

  // Deleting a symlink removes only the link, never the target.
  await files.remove("files-demo", "escape");
  assert.ok(fsSync.existsSync(path.join(outside, "secret.txt")));
  assert.equal(fsSync.existsSync(path.join(root, "escape")), false);

  const upload = path.join(tmpRoot, "upload.tmp");
  await fs.writeFile(upload, "hello");
  const count = await files.upload("files-demo", "wp-content", [
    { originalname: "../../evil/hello.txt", path: upload, size: 5 }
  ]);
  assert.equal(count, 1);
  assert.equal(await fs.readFile(path.join(root, "wp-content/hello.txt"), "utf8"), "hello");
});

test("proxy forwards method, body, and host headers to the WordPress container", async () => {
  let seen;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
      res.writeHead(201, { "content-type": "text/plain", "x-from": "wordpress" });
      res.end("ok");
    });
  });
  await listen(upstream);

  const site = { slug: "proxied", wordpress: { upstream: `127.0.0.1:${upstream.address().port}`, status: "running" } };
  const front = http.createServer((req, res) => {
    req.originalUrl = req.url;
    proxyToWordPress(req, res, site);
  });
  await listen(front);

  const response = await fetch(`http://127.0.0.1:${front.address().port}/wp-login.php?x=1`, {
    method: "POST",
    headers: { host: "proxied.demos.example.com", "content-type": "application/x-www-form-urlencoded" },
    body: "log=owner&pwd=secret"
  });

  assert.equal(response.status, 201);
  assert.equal(response.headers.get("x-from"), "wordpress");
  assert.equal(await response.text(), "ok");
  assert.equal(seen.method, "POST");
  assert.equal(seen.url, "/wp-login.php?x=1");
  assert.equal(seen.body, "log=owner&pwd=secret");
  assert.equal(seen.headers["x-forwarded-proto"], config.publicProtocol);
  assert.ok(seen.headers["x-forwarded-host"]);

  upstream.close();
  front.close();
});

test("proxy shows a friendly page when the container is down", async () => {
  const site = { slug: "down", wordpress: { upstream: "127.0.0.1:1", status: "starting" } };
  const front = http.createServer((req, res) => proxyToWordPress(req, res, site));
  await listen(front);

  const response = await fetch(`http://127.0.0.1:${front.address().port}/`);
  assert.equal(response.status, 502);
  assert.match(await response.text(), /being set up/);
  front.close();
});

test("upsertSite keeps WordPress fields", async () => {
  await upsertSite({ slug: "kept", title: "Kept", type: "wordpress", wordpress: { phpVersion: "8.1" } });
  const site = await findSite("kept");
  assert.equal(site.type, "wordpress");
  assert.equal(site.wordpress.phpVersion, "8.1");
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for background task.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
