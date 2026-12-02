import type { ErrorRequestHandler } from "express";

/**
 * body-parser errors carry the raw request body (`body`) and, for JSON, a
 * message quoting part of it; a statement password can be in either. They are
 * logged by type only.
 */
export function errorHandler(isDev: boolean, log: (...args: unknown[]) => void = console.error): ErrorRequestHandler {
  return (err, _req, res, _next) => {
    const status = Number(err?.status ?? err?.statusCode);
    if (typeof err?.type === "string" && status >= 400 && status < 500) {
      log(`Request body rejected: ${err.type}`);
      res.status(status).json({ error: "Request body rejected" });
      return;
    }
    log("Unhandled error:", err);
    res.status(500).json({
      error: "Internal server error",
      message: isDev ? err?.message : undefined,
    });
  };
}
