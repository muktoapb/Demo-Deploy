const http = require("node:http");
const { config } = require("../config");
const { containerHost } = require("./compose");

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "upgrade"
]);

// Streams a visitor request to the site's WordPress container on the shared Docker network.
function proxyToWordPress(req, res, site, { requestImpl = http.request } = {}) {
  return new Promise((resolve) => {
    const upstreamAddress = site.wordpress?.upstream || containerHost(site.slug);
    const [host, port = "80"] = upstreamAddress.split(":");
    const forwardedFor = [req.headers["x-forwarded-for"], req.socket?.remoteAddress]
      .filter(Boolean)
      .join(", ");

    const headers = {};
    for (const [name, value] of Object.entries(req.headers || {})) {
      if (!HOP_BY_HOP.has(name.toLowerCase())) headers[name] = value;
    }
    headers.host = req.headers.host;
    headers["x-forwarded-host"] = req.headers.host;
    headers["x-forwarded-proto"] = config.publicProtocol;
    if (forwardedFor) headers["x-forwarded-for"] = forwardedFor;

    const upstream = requestImpl({
      host,
      port: Number(port),
      method: req.method,
      path: req.originalUrl || req.url,
      headers,
      timeout: 120000
    }, (upstreamRes) => {
      const responseHeaders = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (!HOP_BY_HOP.has(name.toLowerCase())) responseHeaders[name] = value;
      }
      res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
      upstreamRes.pipe(res);
      upstreamRes.on("end", resolve);
      upstreamRes.on("error", () => {
        res.destroy();
        resolve();
      });
    });

    upstream.on("timeout", () => upstream.destroy(new Error("WordPress did not answer in time.")));
    upstream.on("error", () => {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Retry-After", "15");
        res.end(unavailablePage(site));
      } else {
        res.destroy();
      }
      resolve();
    });

    if (typeof req.pipe === "function" && !["GET", "HEAD"].includes(req.method)) {
      req.pipe(upstream);
    } else {
      upstream.end();
    }
  });
}

function unavailablePage(site) {
  const starting = ["provisioning", "starting"].includes(site.wordpress?.status);
  const heading = starting ? "This site is starting" : "This site is not responding";
  const message = starting
    ? "WordPress is being set up. Refresh in a minute."
    : "The WordPress container is not reachable right now. Try again shortly.";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${starting ? `<meta http-equiv="refresh" content="15">` : ""}
  <title>${heading}</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: system-ui, sans-serif; color: #17202a; background: #f6f7f9; }
    main { width: min(92vw, 420px); }
    h1 { font-size: 1.5rem; margin: 0 0 .5rem; }
    p { margin: 0; color: #5d6875; }
  </style>
</head>
<body>
  <main>
    <h1>${heading}</h1>
    <p>${message}</p>
  </main>
</body>
</html>`;
}

module.exports = { proxyToWordPress };
