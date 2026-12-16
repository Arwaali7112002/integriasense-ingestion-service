import Fastify, { FastifyServerOptions } from "fastify";
import { SqliteDatabase, getHealth } from "./db";
import { ingestBatch } from "./ingest";

export interface AppOptions {
  db: SqliteDatabase;
  bodyLimit: number;
  logger?: FastifyServerOptions["logger"];
}

export function buildApp(options: AppOptions) {
  const app = Fastify({
    bodyLimit: options.bodyLimit,
    logger: options.logger ?? true,
  });

  // Fastify parses text/plain by default, which would turn a wrong content type into a 400.
  // Removing that parser makes an unsupported media type return 415.
  app.removeContentTypeParser("text/plain");

  app.get("/health", async () => getHealth(options.db));

  app.post("/ingest", async (request, reply) => {
    if (!Array.isArray(request.body)) {
      return reply.code(400).send({ error: "Request body must be a JSON array" });
    }
    return ingestBatch(options.db, request.body, request.log);
  });

  return app;
}
