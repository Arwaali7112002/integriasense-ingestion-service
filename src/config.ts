export interface AppConfig {
  port: number;
  dbPath: string;
  bodyLimit: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: parsePositiveInt(env.PORT, 3000, "PORT"),
    dbPath: env.DB_PATH !== undefined && env.DB_PATH.trim() !== "" ? env.DB_PATH : "./data/telemetry.db",
    bodyLimit: parsePositiveInt(env.BODY_LIMIT_BYTES, 1_048_576, "BODY_LIMIT_BYTES"),
  };
}

function parsePositiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}
