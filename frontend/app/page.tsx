"use client";

import { useEffect, useState } from "react";
import { fetchHealth } from "@/lib/api";

type ApiStatus =
  | { kind: "loading" }
  | { kind: "online"; status: string }
  | { kind: "offline" };

function statusDotClass(kind: ApiStatus["kind"]): string {
  switch (kind) {
    case "loading":
      return "animate-pulse bg-neutral-400";
    case "online":
      return "bg-green-500";
    case "offline":
      return "bg-red-500";
  }
}

export default function Home() {
  const [apiStatus, setApiStatus] = useState<ApiStatus>({ kind: "loading" });

  useEffect(() => {
    let active = true;

    fetchHealth()
      .then((health) => {
        if (active) {
          setApiStatus({ kind: "online", status: health.status });
        }
      })
      .catch(() => {
        if (active) {
          setApiStatus({ kind: "offline" });
        }
      });

    return () => {
      active = false;
    };
  }, []);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-8 p-8">
      <h1 className="text-3xl font-semibold tracking-tight">Dashboard AI</h1>

      <section
        aria-label="Backend API status"
        className="flex items-center gap-3 rounded-lg border px-5 py-3 shadow-sm"
      >
        <span
          aria-hidden="true"
          className={`h-2.5 w-2.5 rounded-full ${statusDotClass(apiStatus.kind)}`}
        />
        <p role="status" aria-live="polite" className="text-sm">
          {apiStatus.kind === "loading" && "Checking API…"}
          {apiStatus.kind === "online" && (
            <>API online — status: {apiStatus.status}</>
          )}
          {apiStatus.kind === "offline" && "API unreachable"}
        </p>
      </section>
    </main>
  );
}