/**
 * Postgres event sink (server only).
 * One shared table for all portfolio demos, created on first use. Rows older than
 * 90 days are pruned now and then, so the table stays small without a cron job.
 */
import pg from "pg";
import type { AppEvent, EventSink } from "./events";

export const EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS events (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  app        text NOT NULL,
  action     text NOT NULL,
  question   text,
  detail     jsonb,
  ms         integer,
  ok         boolean,
  ip         text,
  country    text,
  referrer   text,
  user_agent text
);
CREATE INDEX IF NOT EXISTS events_at ON events (at DESC);
CREATE INDEX IF NOT EXISTS events_app_at ON events (app, at DESC);`;

export class PgEventSink implements EventSink {
  private readonly pool: pg.Pool;
  private ready?: Promise<unknown>;

  constructor(
    url: string,
    private readonly app: string,
  ) {
    this.pool = new pg.Pool({
      connectionString: url,
      max: 2,
      connectionTimeoutMillis: 3000,
      statement_timeout: 3000,
      query_timeout: 5000,
      keepAlive: true,
    });
    this.pool.on("error", () => {}); // idle-client errors must not crash the process
  }

  record(e: AppEvent): void {
    this.ready ??= this.pool.query(EVENTS_DDL).catch((err) => {
      this.ready = undefined; // retry the DDL next time
      throw err;
    });
    void this.ready
      .then(() =>
        this.pool.query(
          `INSERT INTO events (app, action, question, detail, ms, ok, ip, country, referrer, user_agent)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            this.app,
            e.action,
            e.question?.slice(0, 2000) ?? null,
            e.detail ? JSON.stringify(e.detail) : null,
            e.ms ?? null,
            e.ok ?? null,
            e.ip ?? null,
            e.country ?? null,
            e.referrer ?? null,
            e.userAgent ?? null,
          ],
        ),
      )
      .then(() => {
        if (Math.random() < 0.01) return this.pool.query("DELETE FROM events WHERE at < now() - interval '90 days'");
      })
      .catch((err: { code?: string }) => {
        if (err?.code === "42P01") this.ready = undefined; // table was dropped: recreate next time
      });
  }
}
