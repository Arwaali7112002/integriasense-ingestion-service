import { NormalizedReading } from "./types";

export const Reasons = {
  notObject: "record must be a JSON object",
  deviceId: "device_id is required and must be a non-empty string",
  timestamp: "timestamp is required and must be a valid ISO 8601 datetime with a timezone",
  kwh: "kwh must be a finite number >= 0, or a numeric string with an optional kWh suffix",
  status: "status is required and must be a non-empty string",
} as const;

const ISO_WITH_TIMEZONE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const KWH_STRING = /^(\d+(?:\.\d+)?)(?:\s*kwh)?$/i;

export type ValidationResult =
  | { ok: true; value: NormalizedReading }
  | { ok: false; deviceId: string | null; reasons: string[] };

export function validateRecord(input: unknown): ValidationResult {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, deviceId: null, reasons: [Reasons.notObject] };
  }

  const record = input as Record<string, unknown>;
  const deviceId = typeof record.device_id === "string" ? record.device_id : null;
  const reasons: string[] = [];

  let normalizedId: string | null = null;
  if (deviceId === null || deviceId.trim() === "") {
    reasons.push(Reasons.deviceId);
  } else {
    normalizedId = deviceId.trim();
  }

  const timestamp = normalizeTimestamp(record.timestamp);
  if (timestamp === null) {
    reasons.push(Reasons.timestamp);
  }

  const kwh = normalizeKwh(record.kwh);
  if (kwh === null) {
    reasons.push(Reasons.kwh);
  }

  let status: string | null = null;
  if (typeof record.status !== "string" || record.status.trim() === "") {
    reasons.push(Reasons.status);
  } else {
    status = record.status.trim();
  }

  if (reasons.length > 0 || normalizedId === null || timestamp === null || kwh === null || status === null) {
    return { ok: false, deviceId, reasons };
  }

  return {
    ok: true,
    value: {
      device_id: normalizedId,
      timestamp,
      kwh,
      status,
    },
  };
}

export function normalizeTimestamp(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const match = ISO_WITH_TIMEZONE.exec(value);
  if (match === null) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7];
  const zone = match[8];

  // Date.UTC treats years 0-99 as 1900-1999, so reject them.
  if (year < 100 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) {
    return null;
  }

  if (zone === undefined) {
    return null;
  }

  let offsetMinutes = 0;
  if (zone !== "Z") {
    const sign = zone.startsWith("+") ? 1 : -1;
    const offsetHours = Number(zone.slice(1, 3));
    const offsetMinutePart = Number(zone.slice(4, 6));
    if (offsetHours > 23 || offsetMinutePart > 59) {
      return null;
    }
    offsetMinutes = sign * (offsetHours * 60 + offsetMinutePart);
  }

  const milliseconds = fractionToMilliseconds(fraction);
  if (milliseconds === null) {
    return null;
  }

  const utcMilliseconds =
    Date.UTC(year, month - 1, day, hour, minute, second, milliseconds) - offsetMinutes * 60_000;
  return new Date(utcMilliseconds).toISOString();
}

export function normalizeKwh(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      return null;
    }
    return value;
  }

  if (typeof value !== "string") {
    return null;
  }

  const match = KWH_STRING.exec(value.trim());
  if (match === null) {
    return null;
  }

  const parsed = Number(match[1]);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

function fractionToMilliseconds(fraction: string | undefined): number | null {
  if (fraction === undefined) {
    return 0;
  }
  const digits = fraction.slice(1);
  if (!/^\d+$/.test(digits)) {
    return null;
  }
  return Number((digits + "000").slice(0, 3));
}
