import pool from "./db.js";

try {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS durable_jobs (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      kind VARCHAR(32) NOT NULL,
      dedupe_key CHAR(64) CHARACTER SET ascii NOT NULL,
      payload JSON NULL,
      attempts INT UNSIGNED NOT NULL DEFAULT 0,
      available_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at DATETIME NULL,
      failed_at DATETIME NULL,
      error_code VARCHAR(80) NULL,
      UNIQUE KEY uq_durable_job (kind, dedupe_key),
      KEY ix_durable_due (kind, finished_at, failed_at, available_at, id)
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS outbound_delivery_steps (
      step_key VARCHAR(191) CHARACTER SET ascii NOT NULL PRIMARY KEY,
      state ENUM('SENDING','SENT','HELD','FAILED','UNCERTAIN') NOT NULL,
      attempt_token CHAR(36) CHARACTER SET ascii NOT NULL,
      message_id VARCHAR(255) NULL
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payment_flow_sessions (
      order_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
      flow_session_id BIGINT UNSIGNED NOT NULL,
      finished_at DATETIME NULL
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS broadcast_delivery_runs (
      campaign_id INT NOT NULL PRIMARY KEY,
      CONSTRAINT fk_broadcast_delivery_run_campaign
        FOREIGN KEY (campaign_id) REFERENCES broadcast_campaigns(id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
} finally {
  await pool.end();
}
