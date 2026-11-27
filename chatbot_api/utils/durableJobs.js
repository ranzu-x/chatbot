import { createHash } from "node:crypto";
import pool from "../db.js";
import { lockedJob, withJobLock } from "./jobLock.js";

const MAX_ATTEMPTS = 10;

export function jobKey(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function webhookJobKey(provider, agencyId, integrationId, body) {
  const content = provider === "telegram" && body.update_id != null ? body.update_id :
    JSON.stringify(body, (_key, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
    });
  return jobKey(provider, String(agencyId), integrationId == null ? null : String(integrationId), content);
}

export async function enqueueJob(db, kind, key, payload) {
  const [result] = await db.query(
    `INSERT INTO durable_jobs (kind, dedupe_key, payload) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
    [kind, key, JSON.stringify(payload)]
  );
  return result.insertId;
}

export async function runDurableJob(id, kind, handler) {
  return withJobLock(`durable:${id}`, async () => {
    const [[job]] = await pool.query(
      "SELECT * FROM durable_jobs WHERE id = ? AND kind = ? AND finished_at IS NULL AND failed_at IS NULL AND available_at <= NOW()",
      [id, kind]
    );
    if (!job) return;
    try {
      const payload = typeof job.payload === "string" ? JSON.parse(job.payload) : job.payload;
      await handler(payload);
      await pool.query("UPDATE durable_jobs SET finished_at = NOW(), payload = NULL, error_code = NULL WHERE id = ?", [id]);
    } catch (err) {
      const attempts = job.attempts + 1;
      const terminal = err.permanent || attempts >= MAX_ATTEMPTS;
      const delay = Math.min(3600, 5 * 2 ** (attempts - 1));
      // Store an error classification only. Fetch/SQL exceptions may include private data.
      const code = String(err.code || err.name || "Error").replace(/[^a-z0-9_-]/gi, "").slice(0, 80);
      await pool.query(
        `UPDATE durable_jobs SET attempts = ?, available_at = DATE_ADD(NOW(), INTERVAL ? SECOND),
         failed_at = IF(?, NOW(), NULL), error_code = ? WHERE id = ?`,
        [attempts, delay, terminal, code, id]
      );
      console.warn(`[Durable jobs] ${kind} #${id}, attempt ${attempts}, ${terminal ? "failed" : "retry scheduled"} (${code})`);
    }
  });
}

export function startDurableWorker(kind, handler) {
  const tick = lockedJob(`durable-worker:${kind}`, async () => {
    const [jobs] = await pool.query(
      "SELECT id FROM durable_jobs WHERE kind = ? AND finished_at IS NULL AND failed_at IS NULL AND available_at <= NOW() ORDER BY id LIMIT 50",
      [kind]
    );
    for (const { id } of jobs) await runDurableJob(id, kind, handler);
    // Keep webhook dedupe records for provider retries and delete failed payloads after seven days.
    if (kind === "webhook") {
      await pool.query(
        "DELETE FROM durable_jobs WHERE kind = 'webhook' AND (finished_at < NOW() - INTERVAL 7 DAY OR failed_at < NOW() - INTERVAL 7 DAY) LIMIT 500"
      );
    }
  });
  tick();
  setInterval(tick, 5000).unref();
  return tick;
}
