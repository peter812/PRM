/** Local Centrifuge policies (Policies section of /settings/centrifuge). Shared by server and client. */
export const SEND_POLICIES = ["none", "update_public", "public", "all"] as const;
export type SendPolicy = (typeof SEND_POLICIES)[number];

/**
 * DECISION: "all" is added to the three pull options asked for so the default keeps today's behaviour
 * (accept every commit the server sends).
 */
export const PULL_POLICIES = ["none", "public", "existing", "all"] as const;
export type PullPolicy = (typeof PULL_POLICIES)[number];

export const DEFAULT_SEND_POLICY: SendPolicy = "all";
export const DEFAULT_PULL_POLICY: PullPolicy = "all";

export interface CentrifugePolicies {
  send: SendPolicy;
  pull: PullPolicy;
}
