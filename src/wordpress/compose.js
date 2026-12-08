const path = require("node:path");
const { config } = require("../config");

const SERVICE_NAME = "wordpress";

function containerHost(slug) {
  return `dd-wp-${slug}`;
}

function appName(slug) {
  return `dd-wp-${slug}`.slice(0, 63);
}

function phpImage(phpVersion) {
  assertPhpVersion(phpVersion);
  return `wordpress:php${phpVersion}-apache`;
}

function assertPhpVersion(phpVersion) {
  if (!config.wordpress.phpVersions.includes(String(phpVersion))) {
    throw new Error(`Choose a PHP version: ${config.wordpress.phpVersions.join(", ")}.`);
  }
  return String(phpVersion);
}

// Runs inside the container before Apache starts: raise PHP upload limits for real sites.
const PHP_INI = [
  "upload_max_filesize=128M",
  "post_max_size=128M",
  "memory_limit=256M",
  "max_execution_time=120"
].join("\\n");

function wordpressConfigExtra(publicUrl) {
  return [
    "if (isset($_SERVER['HTTP_X_FORWARDED_PROTO']) && $_SERVER['HTTP_X_FORWARDED_PROTO'] === 'https') { $_SERVER['HTTPS'] = 'on'; }",
    `define('WP_HOME', '${publicUrl}');`,
    `define('WP_SITEURL', '${publicUrl}');`,
    "define('FS_METHOD', 'direct');"
  ].join("\n");
}

// JSON is valid YAML, so we build the compose file as an object and avoid YAML quoting bugs.
// `$` is doubled because Docker Compose treats `$name` as variable interpolation.
function buildComposeFile({ slug, phpVersion, publicUrl, db }) {
  const host = containerHost(slug);
  const network = config.wordpress.network;
  const compose = {
    services: {
      [SERVICE_NAME]: {
        image: phpImage(phpVersion),
        restart: "unless-stopped",
        command: [
          "bash",
          "-c",
          `printf '${PHP_INI}\\n' > /usr/local/etc/php/conf.d/demo-deploy.ini && exec docker-entrypoint.sh apache2-foreground`
        ],
        environment: {
          WORDPRESS_DB_HOST: `${config.wordpress.dbHost}:${config.wordpress.dbPort}`,
          WORDPRESS_DB_NAME: db.database,
          WORDPRESS_DB_USER: db.user,
          WORDPRESS_DB_PASSWORD: db.password,
          WORDPRESS_CONFIG_EXTRA: wordpressConfigExtra(publicUrl)
        },
        volumes: [`${path.posix.join(config.wordpress.hostDir, slug)}:/var/www/html`],
        networks: {
          [network]: { aliases: [host] }
        },
        labels: {
          "demo-deploy.site": slug
        }
      }
    },
    networks: {
      [network]: { external: true }
    }
  };

  return escapeDollars(JSON.stringify(compose, null, 2));
}

function escapeDollars(text) {
  // A replacer function is needed: in a replacement string "$$" means a single "$".
  return text.replaceAll("$", () => "$$");
}

// Swap only the image tag in an existing compose file (keeps the stored DB password untouched).
function withPhpVersion(composeFile, phpVersion) {
  const image = phpImage(phpVersion);
  const pattern = /"image":\s*"wordpress:php[0-9.]+-apache"/;
  if (!pattern.test(composeFile)) {
    throw new Error("This site's Dokploy compose file was edited by hand; change the PHP version in Dokploy instead.");
  }
  return composeFile.replace(pattern, `"image": "${image}"`);
}

module.exports = {
  SERVICE_NAME,
  appName,
  assertPhpVersion,
  buildComposeFile,
  containerHost,
  phpImage,
  withPhpVersion
};
