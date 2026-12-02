import { useEffect } from "react";
import type { Query } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import type { Task } from "@shared/schema";

const isPerAccountTrackingJobsQuery = (query: Query) => {
  const key0 = query.queryKey[0];
  if (key0 === "/api/social-accounts" && query.queryKey[2] === "tracking-jobs") {
    return true;
  }
  return (
    typeof key0 === "string" &&
    key0.startsWith("/api/social-accounts/") &&
    key0.endsWith("/tracking-jobs")
  );
};

const invalidateTrackingJobs = () => {
  void queryClient.invalidateQueries({ queryKey: ["/api/tracking-jobs/current"] });
  void queryClient.invalidateQueries({ predicate: isPerAccountTrackingJobsQuery });
};

/**
 * Subscribes to `/api/v1/events/stream` SSE events and keeps task, tracking-job,
 * image-task, story-run, and worker-status React Query caches synchronized.
 */
export function useTaskSSE(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;

    const es = new EventSource("/api/v1/events/stream", { withCredentials: true });
    let hasConnectedOnce = false;
    let trackingDebounce: ReturnType<typeof setTimeout> | null = null;
    let imageTaskDebounce: ReturnType<typeof setTimeout> | null = null;

    const scheduleTrackingInvalidate = () => {
      if (trackingDebounce) clearTimeout(trackingDebounce);
      trackingDebounce = setTimeout(() => {
        trackingDebounce = null;
        invalidateTrackingJobs();
      }, 150);
    };

    const scheduleImageTaskInvalidate = () => {
      if (imageTaskDebounce) clearTimeout(imageTaskDebounce);
      imageTaskDebounce = setTimeout(() => {
        imageTaskDebounce = null;
        void queryClient.invalidateQueries({ queryKey: ["/api/image-tasks"] });
      }, 150);
    };

    es.addEventListener("connected", () => {
      if (hasConnectedOnce) {
        void queryClient.invalidateQueries({ queryKey: ["/api/tasks/current"] });
        void queryClient.invalidateQueries({ queryKey: ["/api/tasks"] });
        invalidateTrackingJobs();
        void queryClient.invalidateQueries({ queryKey: ["/api/image-tasks"] });
        void queryClient.invalidateQueries({ queryKey: ["/api/stories/runs/current"] });
      }
      hasConnectedOnce = true;
    });

    es.addEventListener("task.updated", (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        if (data.action === "progress" && data.id) {
          const patchTask = (t: Task) =>
            t.id === data.id
              ? {
                  ...t,
                  progress: typeof data.progress === "number" ? data.progress : t.progress,
                  progressMessage:
                    data.progressMessage !== undefined ? data.progressMessage : t.progressMessage,
                }
              : t;
          queryClient.setQueryData<Task[]>(["/api/tasks/current"], (old) => old?.map(patchTask));
          queryClient.setQueryData<Task[]>(["/api/tasks"], (old) => old?.map(patchTask));
          queryClient.setQueryData<Task>([`/api/tasks/${data.id}`], (old) =>
            old ? patchTask(old) : old
          );
        } else {
          void queryClient.invalidateQueries({ queryKey: ["/api/tasks/current"] });
          void queryClient.invalidateQueries({ queryKey: ["/api/tasks"] });
          if (data.id) {
            void queryClient.invalidateQueries({ queryKey: [`/api/tasks/${data.id}`] });
          }
        }
      } catch {}
    });

    es.addEventListener("image_task.updated", (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        if (data.action === "progress" && data.id && data.parentTaskId) {
          queryClient.setQueriesData<{
            items: any[];
            total: number;
            page: number;
            limit: number;
            totalPages: number;
          }>({ queryKey: ["/api/image-tasks", "parent", data.parentTaskId] }, (old) =>
            old
              ? {
                  ...old,
                  items: old.items.map((item) =>
                    item.id === data.id
                      ? {
                          ...item,
                          progress: typeof data.progress === "number" ? data.progress : item.progress,
                          progressMessage:
                            data.progressMessage !== undefined
                              ? data.progressMessage
                              : item.progressMessage,
                        }
                      : item
                  ),
                }
              : old
          );
        } else {
          scheduleImageTaskInvalidate();
        }
      } catch {}
    });

    es.addEventListener("tracking_job.updated", () => {
      scheduleTrackingInvalidate();
    });

    es.addEventListener("story_run.updated", () => {
      void queryClient.invalidateQueries({ queryKey: ["/api/stories/runs/current"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/stories/runs"] });
    });

    es.addEventListener("worker.status", (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        if (typeof data.paused === "boolean") {
          queryClient.setQueryData(["/api/tasks/worker-status"], { paused: data.paused });
        }
      } catch {}
    });

    return () => {
      if (trackingDebounce) clearTimeout(trackingDebounce);
      if (imageTaskDebounce) clearTimeout(imageTaskDebounce);
      es.close();
    };
  }, [enabled]);
}
