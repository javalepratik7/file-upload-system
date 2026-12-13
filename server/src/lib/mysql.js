import mysql from 'mysql2/promise';
import { config } from '../config/index.js';

// A connection pool: reuses connections instead of opening one per query.
export const db = mysql.createPool({
  ...config.mysql,
  waitForConnections: true,
  connectionLimit: 10,
  connectTimeout: 5000,
});

export async function pingMysql() {
  const [rows] = await db.query('SELECT VERSION() AS version');
  return { version: rows[0].version };
}
