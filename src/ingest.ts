import { SqliteDatabase, insertReading, markIngestion } from "./db";
import { IngestResult, RejectedRecord } from "./types";
import { validateRecord } from "./validate";

export interface IngestLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export function ingestBatch(db: SqliteDatabase, records: unknown[], log: IngestLogger): IngestResult {
  const rejected: RejectedRecord[] = [];
  let accepted = 0;
  let duplicatesSkipped = 0;

  const run = db.transaction(() => {
    for (let index = 0; index < records.length; index += 1) {
      const outcome = validateRecord(records[index]);
      if (!outcome.ok) {
        rejected.push({
          index,
          device_id: outcome.deviceId,
          reasons: outcome.reasons,
        });
        log.warn(
          {
            event: "record_rejected",
            index,
            device_id: outcome.deviceId,
            reasons: outcome.reasons,
          },
          "rejected telemetry record",
        );
        continue;
      }

      const inserted = insertReading(db, outcome.value);
      if (inserted.inserted) {
        accepted += 1;
        log.info(
          { event: "record_accepted", device_id: outcome.value.device_id, timestamp: outcome.value.timestamp },
          "accepted telemetry record",
        );
        continue;
      }

      duplicatesSkipped += 1;
      if (inserted.conflict) {
        log.warn(
          {
            event: "duplicate_conflict",
            device_id: outcome.value.device_id,
            timestamp: outcome.value.timestamp,
            existing_kwh: inserted.existingKwh,
            incoming_kwh: outcome.value.kwh,
          },
          "conflicting duplicate reading",
        );
      } else {
        log.info(
          { event: "duplicate_skipped", device_id: outcome.value.device_id, timestamp: outcome.value.timestamp },
          "skipped duplicate reading",
        );
      }
    }

    markIngestion(db, new Date().toISOString());
  });

  run();

  return {
    accepted,
    rejected: {
      count: rejected.length,
      records: rejected,
    },
    duplicates_skipped: duplicatesSkipped,
  };
}
