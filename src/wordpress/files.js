const fs = require("node:fs/promises");
const path = require("node:path");
const yazl = require("yazl");
const { config } = require("../config");
const { extractZip } = require("../deploy");
const { siteFilesDir } = require("./provision");

// File manager for WordPress sites. Every path is checked twice:
// lexically (no "..") and with realpath, so symlinks created inside a site
// (for example by a malicious plugin) can never reach files outside that site.

const MAX_EDIT_BYTES = 2 * 1024 * 1024;
const EDITABLE_EXTENSIONS = new Set([
  ".php", ".css", ".scss", ".less", ".js", ".mjs", ".json", ".html", ".htm", ".txt", ".md",
  ".xml", ".svg", ".ini", ".yml", ".yaml", ".twig", ".sql", ".csv", ".env.example", ".po", ".pot"
]);
const EDITABLE_NAMES = new Set([".htaccess", ".user.ini", "robots.txt", "wp-config.php"]);

function cleanRelativePath(value) {
  const raw = String(value || "");
  if (raw.includes("\0")) throw new Error("Invalid path.");
  const parts = raw.replace(/\\/g, "/").split("/").filter((part) => part && part !== ".");
  if (parts.some((part) => part === "..")) throw new Error("Invalid path.");
  return parts.join("/");
}

function validateName(name) {
  const value = String(name || "").trim();
  if (!value || value === "." || value === ".." || value.length > 255 || /[/\\\0]/.test(value)) {
    throw new Error("Use a file or folder name without slashes.");
  }
  return value;
}

function isInside(root, target) {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

async function siteRoot(slug) {
  const root = siteFilesDir(slug);
  try {
    return { root, realRoot: await fs.realpath(root) };
  } catch {
    throw new Error("This site's files folder does not exist yet.");
  }
}

// Resolve an existing path, following symlinks, and make sure it stays inside the site.
async function resolveExisting(slug, relPath) {
  const { root, realRoot } = await siteRoot(slug);
  const rel = cleanRelativePath(relPath);
  const lexical = path.resolve(root, rel);
  if (!isInside(path.resolve(root), lexical)) throw new Error("Invalid path.");

  let real;
  try {
    real = await fs.realpath(lexical);
  } catch {
    throw new Error("File or folder not found.");
  }
  if (!isInside(realRoot, real)) throw new Error("That path points outside this site.");
  return { rel, abs: real, realRoot };
}

// Resolve a path whose last part may not exist (or is a symlink we act on directly).
async function resolveEntry(slug, relPath) {
  const rel = cleanRelativePath(relPath);
  if (!rel) throw new Error("Choose a file or folder.");
  const parentRel = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel);
  const parent = await resolveExisting(slug, parentRel);
  const name = validateName(path.posix.basename(rel));
  return { rel, abs: path.join(parent.abs, name), parentAbs: parent.abs, realRoot: parent.realRoot };
}

async function lstatOrNull(target) {
  try {
    return await fs.lstat(target);
  } catch {
    return null;
  }
}

function isEditable(name) {
  const lower = name.toLowerCase();
  return EDITABLE_NAMES.has(lower) || EDITABLE_EXTENSIONS.has(path.extname(lower));
}

async function chownTarget(target) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  await fs.lchown(target, config.wordpress.fileUid, config.wordpress.fileGid).catch(() => {});
}

async function list(slug, relPath = "") {
  const dir = await resolveExisting(slug, relPath);
  const stat = await fs.stat(dir.abs);
  if (!stat.isDirectory()) throw new Error("That path is not a folder.");

  const entries = await fs.readdir(dir.abs, { withFileTypes: true });
  const items = await Promise.all(entries.map(async (entry) => {
    const info = await lstatOrNull(path.join(dir.abs, entry.name));
    const type = entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "dir" : "file";
    return {
      name: entry.name,
      path: dir.rel ? `${dir.rel}/${entry.name}` : entry.name,
      type,
      size: info && type === "file" ? info.size : null,
      modifiedAt: info ? info.mtime.toISOString() : null,
      editable: type === "file" && isEditable(entry.name)
    };
  }));

  items.sort((a, b) => (a.type === "dir" ? 0 : 1) - (b.type === "dir" ? 0 : 1) || a.name.localeCompare(b.name));
  return { path: dir.rel, items };
}

async function readText(slug, relPath) {
  const file = await resolveExisting(slug, relPath);
  const stat = await fs.stat(file.abs);
  if (!stat.isFile()) throw new Error("Only files can be edited.");
  if (!isEditable(path.basename(file.rel))) throw new Error("This file type cannot be edited in the browser.");
  if (stat.size > MAX_EDIT_BYTES) throw new Error("This file is too large to edit in the browser (2 MB max).");
  return { path: file.rel, content: await fs.readFile(file.abs, "utf8") };
}

async function writeText(slug, relPath, content) {
  const file = await resolveExisting(slug, relPath);
  const stat = await fs.stat(file.abs);
  if (!stat.isFile()) throw new Error("Only files can be edited.");
  if (!isEditable(path.basename(file.rel))) throw new Error("This file type cannot be edited in the browser.");
  const text = String(content ?? "").replace(/\r\n/g, "\n");
  if (Buffer.byteLength(text) > MAX_EDIT_BYTES) throw new Error("File content is too large (2 MB max).");
  await fs.writeFile(file.abs, text);
}

async function createFolder(slug, dirRel, name) {
  const dir = await resolveExisting(slug, dirRel);
  const target = path.join(dir.abs, validateName(name));
  if (await lstatOrNull(target)) throw new Error("Something with that name already exists.");
  await fs.mkdir(target);
  await chownTarget(target);
}

async function createFile(slug, dirRel, name) {
  const dir = await resolveExisting(slug, dirRel);
  const target = path.join(dir.abs, validateName(name));
  if (await lstatOrNull(target)) throw new Error("Something with that name already exists.");
  await fs.writeFile(target, "", { flag: "wx" });
  await chownTarget(target);
}

async function rename(slug, relPath, newName) {
  const entry = await resolveEntry(slug, relPath);
  if (!(await lstatOrNull(entry.abs))) throw new Error("File or folder not found.");
  const target = path.join(entry.parentAbs, validateName(newName));
  if (await lstatOrNull(target)) throw new Error("Something with that name already exists.");
  await fs.rename(entry.abs, target);
}

async function remove(slug, relPath) {
  const entry = await resolveEntry(slug, relPath);
  if (!(await lstatOrNull(entry.abs))) throw new Error("File or folder not found.");
  // fs.rm never follows symlinks: a link is removed, not its target.
  await fs.rm(entry.abs, { recursive: true, force: true });
}

// Copy uploaded files into a folder. ZIPs can be extracted in place.
async function upload(slug, dirRel, files, { extract = false } = {}) {
  const dir = await resolveExisting(slug, dirRel);
  const dirStat = await fs.stat(dir.abs);
  if (!dirStat.isDirectory()) throw new Error("Uploads must go into a folder.");

  const uploads = (files || []).filter((file) => file.size > 0 || file.originalname);
  if (!uploads.length) throw new Error("Choose at least one file to upload.");

  let count = 0;
  for (const file of uploads) {
    const name = validateName(path.basename(String(file.originalname).replace(/\\/g, "/")));
    if (extract && name.toLowerCase().endsWith(".zip")) {
      const staging = path.join(config.tmpDir, `files-${slug}-${Date.now()}-${count}`);
      await fs.mkdir(staging, { recursive: true });
      try {
        await extractZip(file.path, staging);
        count += await copyTree(staging, dir.abs, dir.realRoot);
      } finally {
        await fs.rm(staging, { recursive: true, force: true });
      }
    } else {
      await copyIntoSite(file.path, path.join(dir.abs, name), dir.realRoot);
      count += 1;
    }
  }
  return count;
}

async function copyIntoSite(source, target, realRoot) {
  const existing = await lstatOrNull(target);
  if (existing?.isSymbolicLink()) throw new Error(`Refusing to overwrite symlink ${path.basename(target)}.`);
  if (existing?.isDirectory()) throw new Error(`A folder named ${path.basename(target)} already exists.`);
  if (!isInside(realRoot, await fs.realpath(path.dirname(target)))) throw new Error("Invalid upload path.");
  await fs.copyFile(source, target);
  await chownTarget(target);
}

async function copyTree(sourceDir, targetDir, realRoot) {
  let count = 0;
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const source = path.join(sourceDir, entry.name);
    const target = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      const existing = await lstatOrNull(target);
      if (existing?.isSymbolicLink()) throw new Error(`Refusing to write through symlink ${entry.name}.`);
      if (existing && !existing.isDirectory()) throw new Error(`A file named ${entry.name} blocks this folder.`);
      if (!existing) {
        await fs.mkdir(target);
        await chownTarget(target);
      }
      count += await copyTree(source, target, realRoot);
    } else if (entry.isFile()) {
      await copyIntoSite(source, target, realRoot);
      count += 1;
    }
  }
  return count;
}

// Returns { type: "file", abs } or { type: "zip", stream, name } for a folder.
async function download(slug, relPath = "") {
  const target = await resolveExisting(slug, relPath);
  const stat = await fs.stat(target.abs);
  if (stat.isFile()) return { type: "file", abs: target.abs, name: path.basename(target.abs) };

  const zip = new yazl.ZipFile();
  await addFolderToZip(zip, target.abs, "", target.realRoot);
  zip.end();
  const name = `${target.rel ? path.basename(target.rel) : slug}.zip`;
  return { type: "zip", stream: zip.outputStream, name };
}

async function addFolderToZip(zip, dir, prefix, realRoot) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await addFolderToZip(zip, abs, rel, realRoot);
    } else if (entry.isFile() && isInside(realRoot, abs)) {
      zip.addFile(abs, rel);
    }
  }
}

module.exports = {
  cleanRelativePath,
  createFile,
  createFolder,
  download,
  isEditable,
  list,
  readText,
  remove,
  rename,
  upload,
  validateName,
  writeText
};
