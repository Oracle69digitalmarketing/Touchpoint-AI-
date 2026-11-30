import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import { pool } from '../db-pg.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(__dirname, '..', 'schema-pg.sql');
const MIGRATION_NAME = '017-guest-mode.sql';
const MIGRATION_PATH = path.join(__dirname, '..', 'migrations', MIGRATION_NAME);

async function bootstrap() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required to bootstrap the evaluator database');
  }

  await pool.query(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  await pool.query(`
    CREATE TABLE IF NOT EXISTS _schema_migrations (
      id         SERIAL PRIMARY KEY,
      filename   TEXT NOT NULL UNIQUE,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  const applied = await pool.query('SELECT filename FROM _schema_migrations WHERE filename = $1', [MIGRATION_NAME]);
  if (applied.rowCount === 0) {
    await pool.query(fs.readFileSync(MIGRATION_PATH, 'utf8'));
    await pool.query('INSERT INTO _schema_migrations (filename) VALUES ($1)', [MIGRATION_NAME]);
    console.log(`Applied: ${MIGRATION_NAME}`);
  } else {
    console.log(`Already applied: ${MIGRATION_NAME}`);
  }
  console.log('Evaluator database bootstrap complete.');
}

bootstrap()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(`Evaluator bootstrap failed: ${error.message}`);
    process.exit(1);
  })
  .finally(() => pool.end());
