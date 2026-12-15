/**
 * Typed API client for the FastAPI backend.
 *
 * Frozen contract (roadmap M0): GET ${API_BASE}/api/health -> 200 {"status": "ok"}
 */

export const API_BASE: string =
  process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000";

export interface Health {
  status: string;
}

/**
 * Fetches the backend health endpoint.
 * Rejects on network error, non-2xx response, or an unexpected payload shape.
 */
export async function fetchHealth(): Promise<Health> {
  const res = await fetch(`${API_BASE}/api/health`, { cache: "no-store" });

  if (!res.ok) {
    throw new Error(`Health check failed with status ${res.status}`);
  }

  const data: unknown = await res.json();
  if (
    typeof data !== "object" ||
    data === null ||
    typeof (data as Health).status !== "string"
  ) {
    throw new Error("Unexpected health response payload");
  }

  return data as Health;
}