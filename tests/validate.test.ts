import { Reasons, normalizeKwh, normalizeTimestamp, validateRecord } from "../src/validate";

describe("normalizeTimestamp", () => {
  it("normalizes an offset timestamp to the same UTC instant", () => {
    expect(normalizeTimestamp("2026-12-16T08:00:00Z")).toBe("2026-12-16T08:00:00.000Z");
    expect(normalizeTimestamp("2026-12-16T10:00:00+02:00")).toBe("2026-12-16T08:00:00.000Z");
    expect(normalizeTimestamp("2026-12-16T03:00:00-05:00")).toBe("2026-12-16T08:00:00.000Z");
  });

  it("rejects missing timezones, invalid dates, and non-strings", () => {
    expect(normalizeTimestamp("2026-12-16T08:00:00")).toBeNull();
    expect(normalizeTimestamp("2026-12-16")).toBeNull();
    expect(normalizeTimestamp("2026-02-31T08:00:00Z")).toBeNull();
    expect(normalizeTimestamp("2026-02-29T00:00:00Z")).toBeNull();
    expect(normalizeTimestamp("2026-13-01T00:00:00Z")).toBeNull();
    expect(normalizeTimestamp("2026-12-16T25:00:00Z")).toBeNull();
    expect(normalizeTimestamp(1734336000000)).toBeNull();
    expect(normalizeTimestamp("")).toBeNull();
    expect(normalizeTimestamp("0026-12-16T08:00:00Z")).toBeNull();
  });

  it("accepts a real leap day", () => {
    expect(normalizeTimestamp("2024-02-29T00:00:00Z")).toBe("2024-02-29T00:00:00.000Z");
  });
});

describe("normalizeKwh", () => {
  it("accepts finite non-negative numbers and optional kWh strings", () => {
    expect(normalizeKwh(0)).toBe(0);
    expect(normalizeKwh(142.5)).toBe(142.5);
    expect(normalizeKwh("198.4 kWh")).toBe(198.4);
    expect(normalizeKwh("198.4kwh")).toBe(198.4);
    expect(normalizeKwh("  12 KWH  ")).toBe(12);
    expect(normalizeKwh("15")).toBe(15);
  });

  it("rejects other units, partial numbers, empties, and non-numeric types", () => {
    expect(normalizeKwh(-12)).toBeNull();
    expect(normalizeKwh("198.4 MWh")).toBeNull();
    expect(normalizeKwh("12abc")).toBeNull();
    expect(normalizeKwh("-5 kWh")).toBeNull();
    expect(normalizeKwh("")).toBeNull();
    expect(normalizeKwh("  ")).toBeNull();
    expect(normalizeKwh(true)).toBeNull();
    expect(normalizeKwh(false)).toBeNull();
    expect(normalizeKwh(null)).toBeNull();
    expect(normalizeKwh(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("validateRecord", () => {
  it("trims device_id and status on a valid record", () => {
    const result = validateRecord({
      device_id: " MTR-001 ",
      timestamp: "2026-12-16T10:00:00+02:00",
      kwh: "198.4 kWh",
      status: " ok ",
    });

    expect(result).toEqual({
      ok: true,
      value: {
        device_id: "MTR-001",
        timestamp: "2026-12-16T08:00:00.000Z",
        kwh: 198.4,
        status: "ok",
      },
    });
  });

  it("collects every field error and keeps a string device_id for the report", () => {
    const result = validateRecord({ device_id: "   ", kwh: null, status: "" });
    expect(result).toEqual({
      ok: false,
      deviceId: "   ",
      reasons: [Reasons.deviceId, Reasons.timestamp, Reasons.kwh, Reasons.status],
    });
  });

  it("rejects non-objects without reading fields", () => {
    expect(validateRecord(["MTR-001"])).toEqual({
      ok: false,
      deviceId: null,
      reasons: [Reasons.notObject],
    });
    expect(validateRecord(null)).toEqual({
      ok: false,
      deviceId: null,
      reasons: [Reasons.notObject],
    });
  });
});
