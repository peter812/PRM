import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useParams } from "wouter";
import { Loader2 } from "lucide-react";

/**
 * Resolves a search hit to the chat page that shows it, then replaces itself with that page.
 * /message-chunks/:id opens a chunk of messages; /message/:id opens one message.
 */
export default function MessageChunkRedirect() {
  const { id } = useParams<{ id: string }>();
  const [location, navigate] = useLocation();
  const link = location.startsWith("/message/") ? `/api/messages/${id}/link` : `/api/message-chunks/${id}`;
  const { data, error } = useQuery<{ href: string }>({ queryKey: [link] });

  useEffect(() => {
    if (data?.href) navigate(data.href, { replace: true });
  }, [data?.href, navigate]);

  return (
    <div className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
      {error ? (error as Error).message : <><Loader2 className="h-4 w-4 animate-spin" /> Opening conversation…</>}
    </div>
  );
}
