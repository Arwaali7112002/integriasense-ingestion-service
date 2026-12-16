import fs from "fs";
import os from "os";
import path from "path";
import { openDatabase } from "../src/db";

describe("readings uniqueness", () => {
  it("is enforced by SQLite primary key, and the first row stays stored", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "integria-db-"));
    const db = openDatabase(path.join(dir, "telemetry.db"));

    try {
      const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'readings'").get() as {
        sql: string;
      };
      expect(schema.sql).toContain("PRIMARY KEY (device_id, timestamp)");

      const insert = db.prepare(
        "INSERT INTO readings (device_id, timestamp, kwh, status) VALUES (?, ?, ?, ?)",
      );
      insert.run("MTR-001", "2026-12-16T08:00:00.000Z", 142.5, "ok");

      expect(() => insert.run("MTR-001", "2026-12-16T08:00:00.000Z", 999, "ok")).toThrow(
        /UNIQUE constraint failed/,
      );

      const stored = db.prepare("SELECT kwh FROM readings WHERE device_id = ?").get("MTR-001") as { kwh: number };
      expect(stored.kwh).toBe(142.5);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
