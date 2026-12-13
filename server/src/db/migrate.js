// Tiny migration runner.
//  1. Creates the database if it doesn't exist (your local MySQL).
//  2. Keeps a `schema_migrations` table of which .sql files already ran.
//  3. Runs any new files in /migrations in name order (001_, 002_, ...).
// Usage: npm run migrate
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { config } from '../config/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

export async function migrate({ log = console.log } = {}) {
  const { database, ...connOpts } = config.mysql;
  if (!/^[A-Za-z0-9_]+$/.test(database)) throw new Error(`Invalid database name "${database}"`);

  // multipleStatements lets one .sql file contain several CREATE TABLEs.
  const conn = await mysql.createConnection({ ...connOpts, multipleStatements: true });
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4`);
    await conn.query(`USE \`${database}\``);
    await conn.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name VARCHAR(255) PRIMARY KEY,
      run_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`);

    const [rows] = await conn.query('SELECT name FROM schema_migrations');
    const done = new Set(rows.map((r) => r.name));
    const files = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();

    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      log(`[migrate] running ${file}`);
      await conn.query(sql);
      await conn.query('INSERT INTO schema_migrations (name) VALUES (?)', [file]);
    }
    log(`[migrate] database "${database}" is up to date`);
  } finally {
    await conn.end();
  }
}

// Run directly: node src/db/migrate.js
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  migrate().catch((err) => {
    console.error(`[migrate] failed: ${err.message}`);
    process.exit(1);
  });
}
