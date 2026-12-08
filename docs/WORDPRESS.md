# One-click WordPress

Demo Deploy can create WordPress sites next to your static demos. Each WordPress site:

- runs in its own `wordpress:php<version>-apache` container, created through the **Dokploy API**
- uses its **own database and user** on one **shared MariaDB** server
- keeps its files in a host folder that the **file manager** in the dashboard can browse and edit
- is served on `https://<slug>.demos.example.com` through Demo Deploy, so pause and visitor passwords still work

WordPress hosting is **off** until all required variables below are set. Static sites keep working the same either way.

## How it fits together

```text
Visitor ─▶ Traefik (wildcard) ─▶ Demo Deploy ─┬─▶ static files
                                              └─▶ dd-wp-<slug>:80  (WordPress container)
                                                        │
                                                        ▼
                                                 shared MariaDB
```

Demo Deploy, the WordPress containers, and MariaDB must all be on the same Docker network (`dokploy-network` by default).

## 1. Create the shared MariaDB

In Dokploy: **Project → Create Service → Database → MariaDB**.

- Set a strong root password.
- Deploy it, then copy its **Internal Host** (looks like `my-project-mariadb-abc123`).
- Turn on Dokploy's scheduled database backups. Every WordPress site lives in this one server.

## 2. Create a Dokploy API key and find the environment ID

- **Settings → Profile → API/CLI → Generate API key**.
- Open the Dokploy project where WordPress sites should appear. The environment ID is in the URL
  (`.../project/<projectId>/environment/<environmentId>`), or call:

  ```sh
  curl -s -H "x-api-key: YOUR_KEY" https://dokploy.example.com/api/project.all
  ```

Your instance's API docs are at `https://dokploy.example.com/swagger`.

## 3. Create the files folder on the server

```sh
sudo mkdir -p /srv/demo-deploy/wp
sudo chown 33:33 /srv/demo-deploy/wp
```

`33` is the `www-data` user inside the WordPress image.

## 4. Mount the folder into Demo Deploy

Demo Deploy needs the same folder at `/app/wp` for the file manager.

- **Dokploy Application:** Advanced → Volumes → **Bind mount**: host path `/srv/demo-deploy/wp`, mount path `/app/wp`.
- **Docker Compose:** already done in `docker-compose.yml` (`${WP_HOST_DIR}:/app/wp`).

Demo Deploy must also be attached to `dokploy-network`. Dokploy Applications are attached automatically.

## 5. Set the environment variables

| Name | Required | Example | Purpose |
| --- | --- | --- | --- |
| `DOKPLOY_URL` | Yes | `https://dokploy.example.com` | Dokploy dashboard URL |
| `DOKPLOY_API_KEY` | Yes | `…` | API key from step 2 |
| `DOKPLOY_ENVIRONMENT_ID` | Yes | `…` | Where WordPress compose apps are created |
| `DOKPLOY_SERVER_ID` | No | `…` | Only for multi-server Dokploy setups |
| `DOKPLOY_NETWORK` | No | `dokploy-network` | Shared Docker network |
| `MARIADB_HOST` | Yes | `my-project-mariadb-abc123` | Internal host of the shared MariaDB |
| `MARIADB_PORT` | No | `3306` | MariaDB port |
| `MARIADB_ROOT_USER` | No | `root` | User allowed to create databases and users |
| `MARIADB_ROOT_PASSWORD` | Yes | `…` | Password for that user |
| `WP_HOST_DIR` | Yes | `/srv/demo-deploy/wp` | Absolute folder **on the Docker host** |
| `WP_FILES_DIR` | No | `/app/wp` | Same folder **inside** Demo Deploy (Dockerfile default) |

If only some required variables are set, Demo Deploy refuses to start and lists what is missing.

Redeploy Demo Deploy after changing variables.

## Using it

1. **New deployment → WordPress**.
2. Enter name, subdomain, admin username, email and password, and choose a PHP version (8.1–8.4).
3. Demo Deploy creates the database, the Dokploy compose app `dd-wp-<slug>`, waits for WordPress, and completes the install for you. The card shows **Setting up**, then **Live** (about a minute; the first pull of a PHP image takes longer).

The admin password is sent once to WordPress and is never stored by Demo Deploy.

New sites ask search engines not to index them (Settings → Reading in WordPress to change).

### Managing a site

Open **Sites → Manage site**:

- **Open WP Admin** / **File manager**
- **PHP version**: switches the image tag and redeploys. Files and database are untouched.
- **Retry setup**: shown when setup failed (for example a wrong API key). Fix the cause, then retry.
- **Delete**: type the subdomain to confirm. Removes the Dokploy app, drops the database and user, and deletes the files.

### File manager

Browse folders, upload files (ZIPs can be extracted in place), create files and folders, rename, delete, download a file or a whole folder as ZIP, and edit text files (PHP, CSS, JS, HTML, JSON, `.htaccess`, …, up to 2 MB).

All paths are confined to that site's folder; symlinks that point outside it are refused.

PHP limits inside each container: 128 MB uploads, 256 MB memory.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| "Dokploy … failed (401)" | `DOKPLOY_API_KEY` |
| "Dokploy … failed (400)" mentioning environment | `DOKPLOY_ENVIRONMENT_ID` |
| "WordPress cannot connect to MariaDB" | `MARIADB_HOST`, and that MariaDB is on `dokploy-network` |
| "did not start in time" | App logs of `dd-wp-<slug>` in Dokploy; first image pull can be slow, then Retry |
| Site shows "This site is not responding" | Container stopped or Demo Deploy is not on `dokploy-network` |
| File manager says the folder does not exist | `/app/wp` mount and `WP_HOST_DIR` point to the same host folder |
| Uploads fail with permission errors in WordPress | `sudo chown -R 33:33 /srv/demo-deploy/wp/<slug>` |

## Backups

Back up both:

- the MariaDB server (Dokploy database backups)
- the `WP_HOST_DIR` folder on the host
