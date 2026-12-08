const crypto = require("node:crypto");
const { config } = require("../config");

// One shared MariaDB server; each WordPress site gets its own database and user,
// so a compromised site cannot read or change another site's data.

function databaseNames(slug) {
  const base = String(slug).replace(/[^a-z0-9]/g, "_").slice(0, 40);
  const hash = crypto.createHash("sha256").update(String(slug)).digest("hex").slice(0, 6);
  const name = `wp_${base}_${hash}`;
  return { database: name, user: name };
}

function assertIdentifier(value) {
  if (!/^[a-z0-9_]{1,64}$/.test(value)) {
    throw new Error(`Unsafe database identifier: ${value}`);
  }
  return value;
}

function randomPassword() {
  return crypto.randomBytes(24).toString("base64url");
}

async function connect() {
  let mysql;
  try {
    mysql = require("mysql2/promise");
  } catch {
    throw new Error("The mysql2 package is missing. Run pnpm install.");
  }

  return mysql.createConnection({
    host: config.wordpress.dbHost,
    port: config.wordpress.dbPort,
    user: config.wordpress.dbRootUser,
    password: config.wordpress.dbRootPassword,
    connectTimeout: 10000
  });
}

function createDatabaseManager({ connectImpl = connect } = {}) {
  async function withConnection(callback) {
    const connection = await connectImpl();
    try {
      return await callback(connection);
    } finally {
      await connection.end();
    }
  }

  return {
    async create(slug) {
      const { database, user } = databaseNames(slug);
      const password = randomPassword();
      assertIdentifier(database);
      assertIdentifier(user);

      await withConnection(async (db) => {
        await db.query(
          `CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
        );
        await db.query("CREATE USER IF NOT EXISTS ?@'%' IDENTIFIED BY ?", [user, password]);
        // Reset the password in case the user already existed from an earlier failed attempt.
        await db.query("ALTER USER ?@'%' IDENTIFIED BY ?", [user, password]);
        await db.query(`GRANT ALL PRIVILEGES ON \`${database}\`.* TO ?@'%'`, [user]);
        await db.query("FLUSH PRIVILEGES");
      });

      return { database, user, password };
    },

    async drop(slug) {
      const { database, user } = databaseNames(slug);
      assertIdentifier(database);
      assertIdentifier(user);

      await withConnection(async (db) => {
        await db.query(`DROP DATABASE IF EXISTS \`${database}\``);
        await db.query("DROP USER IF EXISTS ?@'%'", [user]);
      });
    },

    async ping() {
      await withConnection((db) => db.query("SELECT 1"));
    }
  };
}

module.exports = { createDatabaseManager, databaseNames };
