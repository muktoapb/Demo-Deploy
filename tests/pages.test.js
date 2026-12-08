const test = require("node:test");
const assert = require("node:assert/strict");
const {
  dashboardPage,
  fileEditorPage,
  filesPage,
  newSitePage,
  settingsPage,
  sitesPage
} = require("../src/pages");

const context = {
  sites: [{
    slug: "acme-demo",
    title: "<Acme>",
    group: "Launches",
    spaFallback: true,
    views: {
      count: 1,
      total: 3,
      visitorHashes: ["visitor-hash"],
      lastVisitedAt: "2026-01-02T00:00:00.000Z",
      daily: [{ date: "2026-01-02", count: 3 }],
      paths: [{ name: "/", count: 2 }, { name: "/pricing", count: 1 }],
      referrers: [{ name: "Direct", count: 2 }, { name: "example.net", count: 1 }]
    },
    access: {
      paused: true,
      password: { algorithm: "scrypt", salt: "salt", key: "key" }
    },
    deployedAt: "2026-01-01T00:00:00.000Z"
  }],
  adminUser: "admin",
  baseDomain: "example.com",
  maxUploadMb: 100,
  csrfToken: "signed-form-token",
  siteUrl: (slug) => `https://${slug}.example.com`
};

test("renders the overview as its own active page", () => {
  const html = dashboardPage(context);

  assert.match(html, /<h1>Overview<\/h1>/);
  assert.match(html, /src="\/assets\/logo-generated\.png"/);
  assert.match(html, /rel="icon" href="\/assets\/logo-generated\.png"/);
  assert.match(html, /href="\/" aria-current="page"/);
  assert.match(html, /Recent deployments/);
  assert.match(html, /Unique views/);
  assert.match(html, /href="\/sites\/new"/);
});

test("renders grouped site controls safely on the sites page", () => {
  const html = sitesPage(context);

  assert.match(html, /<h1>Sites<\/h1>/);
  assert.match(html, /href="\/sites" aria-current="page"/);
  assert.match(html, /data-site-group="Launches"/);
  assert.match(html, /data-preview-dialog/);
  assert.match(html, /data-preview-size="desktop"/);
  assert.match(html, /data-preview-size="tablet"/);
  assert.match(html, /data-preview-size="mobile"/);
  assert.match(html, /__demo_deploy_preview=1/);
  assert.match(html, /data-preview-open-url="https:\/\/acme-demo\.example\.com"/);
  assert.match(html, /sandbox="allow-scripts allow-forms allow-same-origin" data-preview-frame/);
  assert.match(html, /class="nav-icon"/);
  assert.doesNotMatch(html, /<span>Preview site<\/span>/);
  assert.match(html, /data-manage-open/);
  assert.match(html, /data-manage-dialog/);
  assert.match(html, /Analytics/);
  assert.match(html, /Unique visitors/);
  assert.match(html, /Total visits/);
  assert.match(html, />3<\/strong>/);
  assert.match(html, /Top pages/);
  assert.match(html, /\/pricing/);
  assert.match(html, /Referrers/);
  assert.match(html, /example\.net/);
  assert.match(html, /Site settings/);
  assert.match(html, /Single-page app fallback/);
  assert.match(html, /Replace deployment/);
  assert.match(html, /data-upload-dropzone/);
  assert.match(html, /Drag a ZIP file or website folder here/);
  assert.match(html, /Choose one \.zip file/);
  assert.match(html, /Select a folder containing index\.html/);
  assert.match(html, /Site is live/);
  assert.match(html, /Password protection/);
  assert.match(html, /data-protection-toggle/);
  assert.match(html, /status-paused/);
  assert.match(html, /mobile-brandbar/);
  assert.doesNotMatch(html, /manage-box/);
  assert.match(html, /1 view/);
  assert.match(html, /name="_csrf" value="signed-form-token"/);
  assert.match(html, /&lt;Acme&gt;/);
  assert.doesNotMatch(html, /<Acme>/);
});

test("renders deployment controls only on the new deployment page", () => {
  const html = newSitePage(context);

  assert.match(html, /<h1>New deployment<\/h1>/);
  assert.match(html, /href="\/sites\/new" aria-current="page"/);
  assert.match(html, /action="\/sites" enctype="multipart\/form-data"/);
  assert.match(html, /Choose a folder with index.html/);
  assert.match(html, /data-upload-form/);
  assert.match(html, /data-upload-dropzone/);
  assert.match(html, /Drag a ZIP file or website folder here/);
  assert.match(html, /dashboard\.css\?v=[a-f0-9]{12}/);
  assert.match(html, /dashboard\.js\?v=[a-f0-9]{12}/);
  assert.match(html, /Password protect this site/);
  assert.match(html, /name="sitePassword" type="password"/);
  assert.match(html, /data-has-password="false"/);
  assert.doesNotMatch(html, /data-preview-dialog/);
});

test("renders account and password controls on the settings page", () => {
  const html = settingsPage(context);

  assert.match(html, /<h1>Settings<\/h1>/);
  assert.match(html, /href="\/settings" aria-current="page"/);
  assert.match(html, /Change password/);
  assert.match(html, /Signed in as admin/);
  assert.match(html, /End your current dashboard session/);
  assert.match(html, /example.com/);
  assert.match(html, /100 MB per file/);
});

const wordpressSite = {
  slug: "shop",
  title: "Shop",
  group: "",
  type: "wordpress",
  access: { paused: false, password: null },
  deployedAt: "2026-01-01T00:00:00.000Z",
  wordpress: {
    phpVersion: "8.2",
    status: "failed",
    error: "WordPress did not start in time.",
    installed: false,
    adminUser: "owner",
    adminEmail: "owner@example.com"
  }
};

test("renders the one-click WordPress form when hosting is configured", () => {
  const html = newSitePage({
    ...context,
    siteType: "wordpress",
    wordpressEnabled: true,
    phpVersions: ["8.1", "8.2", "8.3", "8.4"],
    defaultPhpVersion: "8.3"
  });

  assert.match(html, /action="\/sites\/wordpress"/);
  assert.match(html, /name="adminPassword" type="password"/);
  assert.match(html, /<option value="8\.3" selected>PHP 8\.3<\/option>/);
  assert.match(html, /href="\/sites\/new\?type=wordpress" aria-current="page"/);
  assert.doesNotMatch(html, /data-upload-dropzone/);

  const disabled = newSitePage({ ...context, siteType: "wordpress", wordpressEnabled: false });
  assert.match(disabled, /WordPress hosting is not set up/);
});

test("renders WordPress cards and manage controls", () => {
  const html = sitesPage({ ...context, sites: [wordpressSite], phpVersions: ["8.1", "8.2", "8.3", "8.4"] });

  assert.match(html, /WordPress · PHP 8\.2/);
  assert.match(html, /status-failed/);
  assert.match(html, /action="\/sites\/shop\/php"/);
  assert.match(html, /<option value="8\.2" selected>PHP 8\.2<\/option>/);
  assert.match(html, /action="\/sites\/shop\/retry"/);
  assert.match(html, /href="\/sites\/shop\/files"/);
  assert.match(html, /\/wp-admin\//);
  assert.match(html, /name="confirmSlug"/);
  assert.doesNotMatch(html, /Replace deployment/);
  assert.doesNotMatch(html, /Single-page app fallback/);
});

test("renders the file manager and editor", () => {
  const html = filesPage({
    ...context,
    site: wordpressSite,
    listing: {
      path: "wp-content",
      items: [
        { name: "themes", path: "wp-content/themes", type: "dir", size: null, modifiedAt: null, editable: false },
        { name: "<x>.php", path: "wp-content/<x>.php", type: "file", size: 2048, modifiedAt: "2026-01-01T00:00:00.000Z", editable: true }
      ]
    }
  });

  assert.match(html, /action="\/sites\/shop\/files\/upload" enctype="multipart\/form-data"/);
  assert.match(html, /href="\/sites\/shop\/files\?path=wp-content%2Fthemes"/);
  assert.match(html, /files\/edit\?path=wp-content%2F%3Cx%3E\.php/);
  assert.match(html, /&lt;x&gt;\.php/);
  assert.doesNotMatch(html, /<x>\.php/);
  assert.match(html, /2\.0 KB/);
  assert.match(html, /Up one folder/);

  const editor = fileEditorPage({
    ...context,
    site: wordpressSite,
    file: { path: "wp-content/style.css", content: "</textarea><script>" }
  });
  assert.match(editor, /&lt;\/textarea&gt;&lt;script&gt;/);
  assert.match(editor, /action="\/sites\/shop\/files\/save"/);
});
