import fs from "fs";
import os from "os";
import path from "path";
import { Writable } from "stream";
import { FastifyInstance } from "fastify";
import { buildApp } from "../src/app";
import { SqliteDatabase, openDatabase } from "../src/db";
import { Reasons } from "../src/validate";

interface LogLine {
  level: number;
  event?: string;
  device_id?: string | null;
  timestamp?: string;
  reasons?: string[];
  msg?: string;
}

interface TestContext {
  app: FastifyInstance;
  db: SqliteDatabase;
  dir: string;
  lines: LogLine[];
  baseUrl: string;
}

interface HttpResult {
  statusCode: number;
  json: () => Record<string, any>;
}

const sample = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "sample_telemetry.json"), "utf8"),
) as unknown[];

function createApp(bodyLimit = 1_048_576): TestContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "integria-app-"));
  const lines: LogLine[] = [];
  let buffer = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      buffer += chunk.toString();
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() !== "") {
          lines.push(JSON.parse(line) as LogLine);
        }
        newline = buffer.indexOf("\n");
      }
      callback();
    },
  });

  const db = openDatabase(path.join(dir, "telemetry.db"));
  const app = buildApp({
    db,
    bodyLimit,
    logger: { level: "info", stream },
  });
  return { app, db, dir, lines, baseUrl: "" };
}

async function listen(ctx: TestContext): Promise<void> {
  ctx.baseUrl = await ctx.app.listen({ port: 0, host: "127.0.0.1" });
}

async function send(
  ctx: TestContext,
  options: { method: string; url: string; payload?: unknown; headers?: Record<string, string> },
): Promise<HttpResult> {
  const headers = { ...(options.headers ?? {}) };
  let body: string | undefined;
  if (options.payload !== undefined) {
    if (typeof options.payload === "string") {
      body = options.payload;
    } else {
      body = JSON.stringify(options.payload);
      if (headers["content-type"] === undefined) {
        headers["content-type"] = "application/json";
      }
    }
  }

  const response = await fetch(`${ctx.baseUrl}${options.url}`, {
    method: options.method,
    headers,
    body,
  });
  const text = await response.text();
  return {
    statusCode: response.status,
    json: () => JSON.parse(text) as Record<string, any>,
  };
}

async function closeApp(ctx: TestContext): Promise<void> {
  await ctx.app.close();
  ctx.db.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
}

describe("POST /ingest and GET /health", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = createApp();
    await listen(ctx);
  });

  afterEach(async () => {
    await closeApp(ctx);
  });

  it("reports an empty database before any ingestion", async () => {
    const response = await send(ctx, { method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "ok",
      total_accepted: 0,
      last_ingestion_at: null,
    });
  });

  it("accepts the sample batch, rejects bad rows, and skips the duplicate", async () => {
    const response = await send(ctx, { method: "POST", url: "/ingest", payload: sample });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accepted: 2,
      rejected: {
        count: 2,
        records: [
          { index: 2, device_id: "MTR-003", reasons: [Reasons.kwh] },
          { index: 3, device_id: "", reasons: [Reasons.deviceId] },
        ],
      },
      duplicates_skipped: 1,
    });

    const stored = ctx.db
      .prepare("SELECT device_id, timestamp, kwh, status FROM readings ORDER BY device_id")
      .all() as Array<{ device_id: string; timestamp: string; kwh: number; status: string }>;
    expect(stored).toEqual([
      {
        device_id: "MTR-001",
        timestamp: "2026-12-16T08:00:00.000Z",
        kwh: 142.5,
        status: "ok",
      },
      {
        device_id: "MTR-002",
        timestamp: "2026-12-16T08:00:00.000Z",
        kwh: 198.4,
        status: "ok",
      },
    ]);

    const rejectedLogs = ctx.lines.filter((line) => line.event === "record_rejected");
    expect(rejectedLogs).toEqual([
      expect.objectContaining({
        level: 40,
        device_id: "MTR-003",
        reasons: [Reasons.kwh],
      }),
      expect.objectContaining({
        level: 40,
        device_id: "",
        reasons: [Reasons.deviceId],
      }),
    ]);

    const health = await send(ctx, { method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({
      status: "ok",
      total_accepted: 2,
      last_ingestion_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    });
  });

  it("counts every sample row as rejected or duplicate when the batch is sent again", async () => {
    const first = await send(ctx, { method: "POST", url: "/ingest", payload: sample });
    expect(first.statusCode).toBe(200);
    ctx.lines.length = 0;

    const second = await send(ctx, { method: "POST", url: "/ingest", payload: sample });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({
      accepted: 0,
      rejected: {
        count: 2,
        records: [
          { index: 2, device_id: "MTR-003", reasons: [Reasons.kwh] },
          { index: 3, device_id: "", reasons: [Reasons.deviceId] },
        ],
      },
      duplicates_skipped: 3,
    });
    expect(ctx.lines.filter((line) => line.event === "duplicate_conflict")).toHaveLength(0);

    const health = await send(ctx, { method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json().total_accepted).toBe(2);
  });

  it("logs device_id for accepted and identical duplicate readings", async () => {
    await send(ctx, { method: "POST", url: "/ingest", payload: sample });
    const forDevice = ctx.lines.filter((line) => line.device_id === "MTR-001");
    expect(forDevice.map((line) => line.event)).toEqual(["record_accepted", "duplicate_skipped"]);
  });

  it("accepts an empty array and rejects a record with no device_id field", async () => {
    const empty = await send(ctx, { method: "POST", url: "/ingest", payload: [] });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ accepted: 0, rejected: { count: 0, records: [] }, duplicates_skipped: 0 });

    const missing = await send(ctx, {
      method: "POST",
      url: "/ingest",
      payload: [{ timestamp: "2026-12-16T08:00:00Z", kwh: 1, status: "ok" }],
    });
    expect(missing.statusCode).toBe(200);
    expect(missing.json().rejected.records).toEqual([{ index: 0, device_id: null, reasons: [Reasons.deviceId] }]);
  });

  it("keeps processing a batch that contains a non-object item", async () => {
    const response = await send(ctx, {
      method: "POST",
      url: "/ingest",
      payload: [
        { device_id: "MTR-010", timestamp: "2026-12-16T08:00:00Z", kwh: 5, status: "ok" },
        "not-an-object",
        null,
      ],
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      accepted: 1,
      rejected: {
        count: 2,
        records: [
          { index: 1, device_id: null, reasons: [Reasons.notObject] },
          { index: 2, device_id: null, reasons: [Reasons.notObject] },
        ],
      },
      duplicates_skipped: 0,
    });
  });

  it("rejects messy kwh values and still stores the valid rows", async () => {
    const response = await send(ctx, {
      method: "POST",
      url: "/ingest",
      payload: [
        { device_id: "A", timestamp: "2026-12-16T08:00:00Z", kwh: "198.4 MWh", status: "ok" },
        { device_id: "B", timestamp: "2026-12-16T08:00:00Z", kwh: true, status: "ok" },
        { device_id: "C", timestamp: "2026-12-16T08:00:00Z", kwh: null, status: "ok" },
        { device_id: "D", timestamp: "2026-12-16T08:00:00Z", kwh: "12abc", status: "ok" },
        { device_id: "E", timestamp: "2026-12-16T08:00:00Z", kwh: "", status: "ok" },
        { device_id: "F", timestamp: "2026-12-16T08:00:00Z", kwh: "-5 kWh", status: "ok" },
        { device_id: "G", timestamp: "2026-12-16T08:00:00Z", kwh: "0 kWh", status: "ok" },
        { device_id: "  H  ", timestamp: "2026-12-16T08:00:00Z", kwh: 1, status: " ok " },
      ],
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().accepted).toBe(2);
    expect(response.json().rejected.count).toBe(6);
    expect(response.json().rejected.records.map((record: { reasons: string[] }) => record.reasons)).toEqual([
      [Reasons.kwh],
      [Reasons.kwh],
      [Reasons.kwh],
      [Reasons.kwh],
      [Reasons.kwh],
      [Reasons.kwh],
    ]);

    const stored = ctx.db.prepare("SELECT device_id, kwh, status FROM readings ORDER BY device_id").all();
    expect(stored).toEqual([
      { device_id: "G", kwh: 0, status: "ok" },
      { device_id: "H", kwh: 1, status: "ok" },
    ]);
  });

  it("rejects timestamps without a timezone and impossible calendar dates", async () => {
    const response = await send(ctx, {
      method: "POST",
      url: "/ingest",
      payload: [
        { device_id: "LEAP", timestamp: "2024-02-29T00:00:00Z", kwh: 1, status: "ok" },
        { device_id: "NOLEAP", timestamp: "2026-02-29T00:00:00Z", kwh: 1, status: "ok" },
        { device_id: "NOTZ", timestamp: "2026-12-16T08:00:00", kwh: 1, status: "ok" },
        { device_id: "BADDATE", timestamp: "2026-02-31T08:00:00Z", kwh: 1, status: "ok" },
      ],
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().accepted).toBe(1);
    expect(response.json().rejected).toEqual({
      count: 3,
      records: [
        { index: 1, device_id: "NOLEAP", reasons: [Reasons.timestamp] },
        { index: 2, device_id: "NOTZ", reasons: [Reasons.timestamp] },
        { index: 3, device_id: "BADDATE", reasons: [Reasons.timestamp] },
      ],
    });
  });

  it("treats the same instant in another timezone as a duplicate", async () => {
    const first = await send(ctx, {
      method: "POST",
      url: "/ingest",
      payload: [{ device_id: "MTR-001", timestamp: "2026-12-16T08:00:00Z", kwh: 10, status: "ok" }],
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().accepted).toBe(1);

    const second = await send(ctx, {
      method: "POST",
      url: "/ingest",
      payload: [{ device_id: "MTR-001", timestamp: "2026-12-16T10:00:00+02:00", kwh: 10, status: "ok" }],
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({
      accepted: 0,
      rejected: { count: 0, records: [] },
      duplicates_skipped: 1,
    });
    expect(ctx.lines.filter((line) => line.event === "duplicate_conflict")).toHaveLength(0);

    const rows = ctx.db.prepare("SELECT COUNT(*) AS total FROM readings").get() as { total: number };
    expect(rows.total).toBe(1);
  });

  it("keeps the first kwh and logs a conflict when a duplicate value differs", async () => {
    const first = await send(ctx, {
      method: "POST",
      url: "/ingest",
      payload: [{ device_id: "MTR-001", timestamp: "2026-12-16T08:00:00Z", kwh: 10, status: "ok" }],
    });
    expect(first.statusCode).toBe(200);
    ctx.lines.length = 0;

    const second = await send(ctx, {
      method: "POST",
      url: "/ingest",
      payload: [{ device_id: "MTR-001", timestamp: "2026-12-16T09:00:00+01:00", kwh: 11, status: "ok" }],
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({
      accepted: 0,
      rejected: { count: 0, records: [] },
      duplicates_skipped: 1,
    });

    const stored = ctx.db.prepare("SELECT kwh FROM readings WHERE device_id = ?").get("MTR-001") as { kwh: number };
    expect(stored.kwh).toBe(10);

    const conflicts = ctx.lines.filter((line) => line.event === "duplicate_conflict");
    expect(conflicts).toEqual([
      expect.objectContaining({
        level: 40,
        device_id: "MTR-001",
        timestamp: "2026-12-16T08:00:00.000Z",
        msg: "conflicting duplicate reading",
      }),
    ]);
  });

  it("returns 400 for a JSON body that is not an array and does not record an ingestion", async () => {
    const response = await send(ctx, {
      method: "POST",
      url: "/ingest",
      payload: { device_id: "MTR-001" },
    });
    expect(response.statusCode).toBe(400);

    const health = await send(ctx, { method: "GET", url: "/health" });
    expect(health.json()).toEqual({
      status: "ok",
      total_accepted: 0,
      last_ingestion_at: null,
    });
  });

  it("returns 400 for a non-JSON body", async () => {
    const response = await send(ctx, {
      method: "POST",
      url: "/ingest",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(response.statusCode).toBe(400);
  });

  it("returns 415 for an unsupported content type", async () => {
    const response = await send(ctx, {
      method: "POST",
      url: "/ingest",
      headers: { "content-type": "text/plain" },
      payload: "hello",
    });
    expect(response.statusCode).toBe(415);

    const health = await send(ctx, { method: "GET", url: "/health" });
    expect(health.json().last_ingestion_at).toBeNull();
  });
});

describe("request body limit", () => {
  it("returns 413 when the body exceeds the configured limit", async () => {
    const ctx = createApp(64);
    try {
      await listen(ctx);
      const response = await send(ctx, {
        method: "POST",
        url: "/ingest",
        payload: [{ device_id: "MTR-001", timestamp: "2026-12-16T08:00:00Z", kwh: 1, status: "ok", note: "x".repeat(200) }],
      });
      expect(response.statusCode).toBe(413);

      const health = await send(ctx, { method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({
        status: "ok",
        total_accepted: 0,
        last_ingestion_at: null,
      });
    } finally {
      await closeApp(ctx);
    }
  });
});

describe("restart", () => {
  it("keeps total_accepted and last_ingestion_at on the same SQLite file", async () => {
    const first = createApp();
    await listen(first);

    try {
      const ingested = await send(first, { method: "POST", url: "/ingest", payload: sample });
      expect(ingested.statusCode).toBe(200);
      expect(ingested.json().accepted).toBe(2);

      const before = await send(first, { method: "GET", url: "/health" });
      expect(before.statusCode).toBe(200);
      const beforeBody = before.json();

      await first.app.close();
      first.db.close();

      const reopenedDb = openDatabase(path.join(first.dir, "telemetry.db"));
      const reopenedApp = buildApp({ db: reopenedDb, bodyLimit: 1_048_576, logger: false });
      const second: TestContext = {
        app: reopenedApp,
        db: reopenedDb,
        dir: first.dir,
        lines: [],
        baseUrl: "",
      };
      await listen(second);
      try {
        const after = await send(second, { method: "GET", url: "/health" });
        expect(after.statusCode).toBe(200);
        expect(after.json()).toEqual(beforeBody);
        expect(after.json().total_accepted).toBe(2);
        expect(after.json().last_ingestion_at).toEqual(expect.any(String));

        const again = await send(second, { method: "POST", url: "/ingest", payload: sample });
        expect(again.statusCode).toBe(200);
        expect(again.json().accepted).toBe(0);
        expect(again.json().duplicates_skipped).toBe(3);

        const finalHealth = await send(second, { method: "GET", url: "/health" });
        expect(finalHealth.json().total_accepted).toBe(2);
      } finally {
        await second.app.close();
        second.db.close();
      }
    } finally {
      if (first.db.open) {
        first.db.close();
      }
      fs.rmSync(first.dir, { recursive: true, force: true });
    }
  });
});
