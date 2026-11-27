/**
 * Migration: Mark subscriber as spam
 * Adds `is_spam`, `spam_at`, `spam_reason`, and `spam_by` to `contacts`.
 *
 * When a subscriber is marked as spam, their inbound messages are still
 * recorded for agent review in the Inbox, but ALL bot automations
 * (flow engine, bot rules, AI reply, auto responders, appointments, sequences)
 * are completely suppressed — the bot will not reply to the subscriber at all.
 *
 * Safe to re-run.
 * Run: node migrate_spam_subscriber.js
 */
import mysql from "mysql2/promise";
import dotenv from "dotenv";
import { recordMigration } from "./utils/migrationLedger.js";
dotenv.config();

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  port: process.env.DB_PORT,
  multipleStatements: true,
});

const dbName = process.env.DB_NAME;

async function columnExists(conn, table, column) {
  const [[row]] = await conn.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [dbName, table, column]
  );
  return !!row;
}

async function indexExists(conn, table, indexName) {
  const [rows] = await conn.query(
    `SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ?`,
    [dbName, table, indexName]
  );
  return rows[0].cnt > 0;
}

async function run() {
  const conn = await pool.getConnection();
  try {
    await conn.query(`USE \`${dbName}\``);
    console.log(`\n🏗️  Running spam-subscriber migration on database: ${dbName}\n`);

    if (await columnExists(conn, "contacts", "is_spam")) {
      console.log("⏭️  contacts.is_spam already exists");
    } else {
      await conn.query(`ALTER TABLE contacts ADD COLUMN is_spam TINYINT(1) NOT NULL DEFAULT 0 AFTER is_blocked`);
      await conn.query(`ALTER TABLE contacts ADD COLUMN spam_at DATETIME NULL AFTER is_spam`);
      await conn.query(`ALTER TABLE contacts ADD COLUMN spam_reason VARCHAR(255) NULL AFTER spam_at`);
      await conn.query(`ALTER TABLE contacts ADD COLUMN spam_by INT NULL AFTER spam_reason`);
      console.log("✅ Added contacts.is_spam / spam_at / spam_reason / spam_by");
    }

    if (!(await indexExists(conn, "contacts", "idx_contacts_agency_spam"))) {
      await conn.query(`ALTER TABLE contacts ADD INDEX idx_contacts_agency_spam (agency_id, is_spam)`);
      console.log("✅ Added index idx_contacts_agency_spam");
    } else {
      console.log("⏭️  Index idx_contacts_agency_spam already exists");
    }

    await recordMigration(conn, "migrate_spam_subscriber.js");
    console.log("\n🎉 spam-subscriber migration complete.\n");
  } catch (err) {
    console.error("❌ Migration failed:", err);
    process.exitCode = 1;
  } finally {
    conn.release();
    await pool.end();
  }
}

run();
