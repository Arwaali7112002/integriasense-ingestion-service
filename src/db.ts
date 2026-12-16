import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { HealthResponse, NormalizedReading } from "./types";

export type SqliteDatabase = Database.Database;

export interface InsertOutcome {
  inserted: boolean;
  conflict: boolean;
  existingKwh: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS readings (
  device_id TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  kwh REAL NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (device_id, timestamp)
);

CREATE TABLE IF NOT EXISTS ingestion_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_ingestion_at TEXT
);

INSERT OR IGNORE INTO ingestion_state (id, last_ingestion_at) VALUES (1, NULL);
`;

export function openDatabase(dbPath: string): SqliteDatabase {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.exec(SCHEMA);
  return db;
}

export function insertReading(db: SqliteDatabase, reading: NormalizedReading): InsertOutcome {
  const existing = db
    .prepare("SELECT kwh FROM readings WHERE device_id = ? AND timestamp = ?")
    .get(reading.device_id, reading.timestamp) as { kwh: number } | undefined;

  if (existing !== undefined) {
    return {
      inserted: false,
      conflict: existing.kwh !== reading.kwh,
      existingKwh: existing.kwh,
    };
  }

  try {
    db.prepare("INSERT INTO readings (device_id, timestamp, kwh, status) VALUES (?, ?, ?, ?)").run(
      reading.device_id,
      reading.timestamp,
      reading.kwh,
      reading.status,
    );
    return { inserted: true, conflict: false, existingKwh: null };
  } catch (error) {
    if (!isUniqueConstraint(error)) {
      throw error;
    }
    const raced = db
      .prepare("SELECT kwh FROM readings WHERE device_id = ? AND timestamp = ?")
      .get(reading.device_id, reading.timestamp) as { kwh: number } | undefined;
    return {
      inserted: false,
      conflict: raced !== undefined && raced.kwh !== reading.kwh,
      existingKwh: raced === undefined ? null : raced.kwh,
    };
  }
}

export function markIngestion(db: SqliteDatabase, ingestedAt: string): void {
  db.prepare("UPDATE ingestion_state SET last_ingestion_at = ? WHERE id = 1").run(ingestedAt);
}

export function getHealth(db: SqliteDatabase): HealthResponse {
  const countRow = db.prepare("SELECT COUNT(*) AS total_accepted FROM readings").get() as {
    total_accepted: number;
  };
  const state = db.prepare("SELECT last_ingestion_at FROM ingestion_state WHERE id = 1").get() as {
    last_ingestion_at: string | null;
  };
  return {
    status: "ok",
    total_accepted: countRow.total_accepted,
    last_ingestion_at: state.last_ingestion_at,
  };
}

function isUniqueConstraint(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.startsWith("SQLITE_CONSTRAINT")
  );
}
