import { useQuery } from "@tanstack/react-query";

export type ServiceHealth = {
  ok: boolean;
  status: "online" | "degraded" | "offline" | "not_configured";
  message: string;
};

export type CentrifugeHealth = ServiceHealth & {
  pullAgeMs: number | null;
  pushAgeMs: number | null;
};

/** `centrifuge` is present only while Centrifuge is enabled. */
export type ServiceStatuses = Record<"prm" | "s3" | "compute" | "stories", ServiceHealth> & {
  centrifuge?: CentrifugeHealth;
};

const POLL_INTERVAL_MS = 30_000;

/** The status dot's poll; PrmS3StatusGuard reads the same query, so the page polls once. */
export function useServiceStatuses(enabled: boolean) {
  return useQuery<ServiceStatuses>({
    queryKey: ["/api/status-dot"],
    enabled,
    refetchInterval: POLL_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}
