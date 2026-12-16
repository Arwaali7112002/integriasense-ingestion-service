export interface NormalizedReading {
  device_id: string;
  timestamp: string;
  kwh: number;
  status: string;
}

export interface RejectedRecord {
  index: number;
  device_id: string | null;
  reasons: string[];
}

export interface IngestResult {
  accepted: number;
  rejected: {
    count: number;
    records: RejectedRecord[];
  };
  duplicates_skipped: number;
}

export interface HealthResponse {
  status: "ok";
  total_accepted: number;
  last_ingestion_at: string | null;
}
