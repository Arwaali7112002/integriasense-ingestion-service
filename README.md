# IntegriaSense ingestion service

Validates periodic smart-building meter readings and stores the accepted ones in SQLite. One bad record does not fail the rest of the batch.

## 1. Setup and run

Requires Node.js 22 or newer, npm, and Docker. These commands were run on Windows PowerShell with Node.js v24.14.0 and npm v11.12.0. Local startup using `npm start` and the `/health` endpoint were successfully verified on port 3000. The Docker image and the GitHub Actions workflow use Node 22. The npm scripts are the same in bash.

```powershell
npm ci
npm run typecheck
npm test
npm run build
$env:PORT = "3000"
$env:DB_PATH = ".\data\telemetry.db"
npm start
```

Bash equivalent for the environment variables:

```bash
export PORT=3000
export DB_PATH=./data/telemetry.db
npm start
```

`PORT` defaults to `3000`. `DB_PATH` defaults to `./data/telemetry.db`. `BODY_LIMIT_BYTES` defaults to `1048576`. The process listens on `0.0.0.0`.

In a second terminal, from the project directory. On Windows PowerShell, call `curl.exe` because `curl` is an alias for `Invoke-WebRequest`.

```powershell
curl.exe -s http://localhost:3000/health
curl.exe -s -X POST http://localhost:3000/ingest -H "Content-Type: application/json" --data-binary "@sample_telemetry.json"
```

On an empty database the sample returns HTTP 200:

```json
{"accepted":2,"rejected":{"count":2,"records":[{"index":2,"device_id":"MTR-003","reasons":["kwh must be a finite number >= 0, or a numeric string with an optional kWh suffix"]},{"index":3,"device_id":"","reasons":["device_id is required and must be a non-empty string"]}]},"duplicates_skipped":1}
```

Sending that same file again returns HTTP 200 with `"accepted":0`, `"rejected":{"count":2,...}`, and `"duplicates_skipped":3`.

Before any successful ingest, `/health` is:

```json
{"status":"ok","total_accepted":0,"last_ingestion_at":null}
```

Docker:

```powershell
docker build -t integria-ingest .
docker run -d --name integria-ingest -p 3000:3000 -v integria-data:/data integria-ingest
```

The service inside the container reads `PORT` and `DB_PATH=/data/telemetry.db`. The named volume keeps the database across restarts. The process runs as the image user `node`.

Port 3000 must be free, so stop `npm start` first. Stop the container with `docker stop integria-ingest` and start it again with `docker start integria-ingest`. To replace it (for example after a rebuild), run `docker rm -f integria-ingest` and then the `docker run` command again. The data stays in the `integria-data` volume.

## 2. Troubleshooting playbook

Report: "Sensor MTR-001 shows no new data on the dashboard for the last 2 hours."

Work in this order. The dashboard is not in this repository, so the last step only says when to hand off. Commands that say "inside the container" are `docker exec` against a container named `integria-ingest`. Log lines are JSON on the container's stdout, so they are read from the host with `docker logs`.

### Step 1. Device and connectivity

This service does not open a connection to the meter. Meters push `POST /ingest`. The only connectivity evidence here is whether a request for `MTR-001` arrived.

On the host:

```powershell
docker logs --since 3h integria-ingest
```

Every record with a usable `device_id` is logged as `record_accepted`, `duplicate_skipped`, `duplicate_conflict` or `record_rejected`. Look for `"device_id":"MTR-001"`.

- No line mentions `MTR-001` during the missing window. There is no evidence that the reading reached this service. Escalate to the team that owns the meter and the network path. Do not continue to the dashboard.
- Lines with `"event":"record_accepted"` mean readings are arriving and being stored. Continue to step 2.
- Only `"event":"duplicate_skipped"` lines, repeating the same `timestamp`, mean the meter is resending an old reading (often a stuck clock or a retry loop). Escalate to the device owner.
- A line with `"event":"record_rejected"` and `"device_id":"MTR-001"` means the device did connect and the payload was refused. The `reasons` array says why. Example from a rejected negative reading (this one is `MTR-003` in the sample): `"event":"record_rejected"` with `"reasons":["kwh must be a finite number >= 0, or a numeric string with an optional kWh suffix"]`. Escalate to the device or integration owner with that reason. The dashboard has nothing new because the row was not stored.
- A line with `"event":"duplicate_conflict"` means the device connected again for a timestamp already stored, and the new `kwh` does not match the stored one. The first value is kept. A stuck device clock can look like this when the energy value keeps changing under the same timestamp. Escalate to the device owner. Do not delete the stored row to "make the new value win."

### Step 2. API health and logs

Inside the container:

```powershell
docker exec integria-ingest node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/health').then(async (r) => console.log(r.status, await r.text()))"
```

Expect a line like `200 {"status":"ok","total_accepted":2,"last_ingestion_at":"..."}`.

- The command fails, or the status is not 200. The process is not serving. On the host, `docker ps -a --filter name=integria-ingest` shows whether the container is up, and `docker logs integria-ingest` shows the startup error. Escalate to the platform owner if the container is restarting or the database file cannot be opened.
- `status` is `ok` but `last_ingestion_at` is `null` or older than the missing window. Ingest calls are not succeeding. Go back to step 1 and read the rejection lines.
- `status` is `ok` and `last_ingestion_at` is recent. The API process is healthy. A recent ingest of other meters does not prove `MTR-001` was accepted. Continue to the database.

`total_accepted` is the count of stored rows, not the count from the latest request. `last_ingestion_at` is the server time of the last `POST /ingest` that returned 200. A batch that accepts nothing still updates it. HTTP 400, 413, and 415 do not.

### Step 3. Database

Inside the container:

```powershell
docker exec integria-ingest node -e "const Database=require('better-sqlite3'); const db=new Database(process.env.DB_PATH); db.pragma('busy_timeout = 5000'); console.log(JSON.stringify(db.prepare('SELECT device_id, timestamp, kwh, status FROM readings WHERE device_id = ? ORDER BY timestamp').all('MTR-001'), null, 2)); db.close();"
```

Expect a JSON array. An empty array is `[]`. A stored row looks like:

```json
[
  {
    "device_id": "MTR-001",
    "timestamp": "2026-12-16T08:00:00.000Z",
    "kwh": 142.5,
    "status": "ok"
  }
]
```

`timestamp` is UTC. The same instant sent with another offset, such as `2026-12-16T10:00:00+02:00`, is the same key and will not create a second row.

- `[]`, and step 1 found no `MTR-001` logs. Escalate to the device or network team.
- `[]`, and step 1 found `record_rejected`. The database is correct to have no row. Escalate with the rejection reason.
- The newest `timestamp` is older than the missing window, and logs show repeated `duplicate_skipped` or `duplicate_conflict` for that same timestamp. Treat it as a stuck device clock. Escalate to the device owner with the stored timestamp and `kwh`.
- The newest `timestamp` is inside the last 2 hours. This service has the reading. Continue to the dashboard handoff.

Confirm the restart story if someone says the count reset after a deploy: `total_accepted` and `last_ingestion_at` are stored in `/data/telemetry.db`. `docker restart integria-ingest` keeps them as long as the same volume is mounted. A new container with a new empty volume starts at `total_accepted: 0`.

### Step 4. Dashboard

This repository does not contain the dashboard. There is no dashboard command to run here.

Hand off only when step 2 shows `/health` status `ok` and step 3 shows a `MTR-001` row whose `timestamp` falls inside the reported window. Send the dashboard owner the `device_id`, `timestamp`, and `kwh` from that query. If the database does not have a fresh row, the dashboard is not the fault. Escalate using step 1 or step 3 instead.

## 3. Product and usability proposal

1. Send the facility manager a daily plain-language note, by email or a one-page status view: which meters reported, and which were ignored. Write "Meter MTR-003 was ignored because the energy value was negative," not a JSON reason code.
2. Show one line per meter with the time of the last stored reading and a short status: reporting, repeating an old timestamp, or rejected. A meter that keeps sending the same timestamp should say "clock is not moving; the first reading was kept," so a stuck device clock is visible without reading logs.

## 4. AI workflow note

- **Cursor:** Used to support the implementation of the ingestion service, automated tests, Dockerfile, CI configuration, and README, following the project requirements and implementation plan.
- **Acceptance criteria:** Defined and verified additional cases covering HTTP 413 for oversized payloads, HTTP 415 for unsupported content types, strict timestamp validation, timezone-aware duplicate detection, and conflicting duplicate readings.
- **Claude:** Used as a second reviewer to identify potential gaps in the implementation, including missing logs for accepted and duplicate readings. These gaps were addressed and covered by automated tests.
- **Manual verification:** Ran the full Jest test suite (24 tests passed), targeted acceptance tests, TypeScript type checking, and the production build. Also verified sample ingestion, Docker image build and container startup, health checks, structured logs, and SQLite data persistence across container stop/start.
