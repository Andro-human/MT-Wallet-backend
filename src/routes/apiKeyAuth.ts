import type { Request, Response } from "express";
import { getUserByApiKey } from "../services/supabase.js";

export interface ApiKeyOptions {
  /**
   * Also accept `?api_key=`, for schedulers that cannot set headers. The key
   * then lands in request logs, so only the review and subscription routes
   * the scheduled Claude routine calls allow it.
   */
  allowQueryKey?: boolean;
  lookup?: (apiKey: string) => Promise<{ id: string } | null>;
}

/** Resolves the caller from its API key, or answers 401 and returns null. */
export async function requireApiKey(
  req: Request,
  res: Response,
  { allowQueryKey = false, lookup = getUserByApiKey }: ApiKeyOptions = {},
): Promise<{ id: string } | null> {
  const raw = req.headers["x-api-key"] ?? (allowQueryKey ? req.query.api_key : undefined);
  const apiKey = Array.isArray(raw) ? raw[0] : raw;
  if (!apiKey || typeof apiKey !== "string") {
    res.status(401).json({
      success: false,
      error: allowQueryKey ? "Missing x-api-key header or api_key query param" : "Missing x-api-key header",
    });
    return null;
  }
  const user = await lookup(apiKey);
  if (!user) {
    res.status(401).json({ success: false, error: "Invalid API key" });
    return null;
  }
  return { id: user.id };
}
