import { Pool } from "pg";

// Check for required environment variables for database connection
const requiredEnvs = [
  "DB_HOST",
  "DB_PORT",
  "DB_USER",
  "DB_PASSWORD",
  "DB_NAME",
] as const;

for (const env of requiredEnvs) {
  if (!process.env[env]) {
    throw new Error('[Database Error]: MISSING_ENVIRONMENT_VARIABLE');
  }
}

const port = Number(process.env.DB_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('[Database Error]: INVALID_DB_PORT');
}

// const useSsl = process.env.DB_SSL === "true";

// Create a new PostgreSQL connection pool
export const pool = new Pool({
  host: process.env.DB_HOST,
  port,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  // ssl: useSsl ? { rejectUnauthorized: true } : false,
  max: 10, 
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 2_000,
  query_timeout: 10_000,
});


// Handle unexpected errors on the PostgreSQL client
pool.on("error", (err) => {
  console.error("[Database Error]: UNEXPECTED_ERROR", err);
  process.exit(1);
});