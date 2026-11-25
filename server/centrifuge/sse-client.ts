import { SSE_ALERT, SSE_COMMITS } from "@centrifuge/protocol";
import { log } from "../vite";
import { centrifugeEnabled } from "./config";
import { cfOpenEventStream } from "./transport";

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;

export function startSseClient(
  onCommits: () => void,
  onAlert: (id: string) => void,
): { stop(): void } {
  if (!centrifugeEnabled()) {
    return { stop() {} };
  }

  let stopped = false;
  let controller: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = INITIAL_BACKOFF_MS;

  const dispatchEvent = (eventName: string, dataStr: string) => {
    backoffMs = INITIAL_BACKOFF_MS;
    if (eventName === SSE_COMMITS) {
      onCommits();
    } else if (eventName === SSE_ALERT) {
      let alertId = dataStr;
      try {
        const parsed = JSON.parse(dataStr) as { id?: unknown };
        if (typeof parsed?.id === "string") {
          alertId = parsed.id;
        }
      } catch {
        // Use raw data string if not JSON
      }
      onAlert(alertId);
    }
  };

  const connect = async () => {
    if (stopped) return;
    controller = new AbortController();

    try {
      const res = await cfOpenEventStream(controller.signal);
      if (!res.ok || !res.body) {
        throw new Error(`SSE HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let currentEvent = "message";
      let dataLines: string[] = [];

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let nlIdx: number;
        while ((nlIdx = buffer.indexOf("\n")) !== -1) {
          let line = buffer.slice(0, nlIdx);
          buffer = buffer.slice(nlIdx + 1);
          if (line.endsWith("\r")) line = line.slice(0, -1);

          if (line === "") {
            if (dataLines.length > 0) {
              dispatchEvent(currentEvent, dataLines.join("\n"));
            }
            currentEvent = "message";
            dataLines = [];
            continue;
          }

          if (line.startsWith(":")) {
            continue;
          }

          const colon = line.indexOf(":");
          const field = colon === -1 ? line : line.slice(0, colon);
          let val = colon === -1 ? "" : line.slice(colon + 1);
          if (val.startsWith(" ")) val = val.slice(1);

          if (field === "event") {
            currentEvent = val;
          } else if (field === "data") {
            dataLines.push(val);
          }
        }
      }
    } catch (err) {
      if (stopped) return;
      log(`[Centrifuge SSE] disconnected: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (!stopped) {
      const delay = backoffMs;
      backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      reconnectTimer = setTimeout(() => {
        void connect();
      }, delay);
      reconnectTimer.unref?.();
    }
  };

  void connect();

  return {
    stop() {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      controller?.abort();
      controller = null;
    },
  };
}
