import { useQuery } from "@tanstack/react-query";

/** OSINT UI outside Settings shows only when "Enable OSINT features" is on (Settings → OSINT). */
export function useOsintEnabled() {
  const { data } = useQuery<Record<string, string | null>>({ queryKey: ["/api/settings"] });
  return data?.osint_features_enabled === "true";
}
