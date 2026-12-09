import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Loader2, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

interface ImagelessPost {
  id: string;
  instagramPk: string | null;
  socialAccountId: string;
  username: string;
  ownerName: string | null;
  isDeleted: boolean;
  postedAt: string | null;
}

export default function ImagelessPostsDemoPage() {
  const { data, isFetching, error, refetch } = useQuery<ImagelessPost[]>({
    queryKey: ["/api/demos/imageless-posts"],
    enabled: false,
  });
  const { toast } = useToast();
  const [confirming, setConfirming] = useState(false);

  const deleteAndScan = useMutation({
    mutationFn: async () =>
      (await apiRequest("POST", "/api/demos/imageless-posts/delete-and-scan")).json() as Promise<{
        deleted: number;
        scansQueued: number;
        scansAlreadyQueued: number;
      }>,
    onSuccess: (r) => {
      toast({
        title: `Deleted ${r.deleted} post${r.deleted === 1 ? "" : "s"}`,
        description: `Queued ${r.scansQueued} account scan${r.scansQueued === 1 ? "" : "s"}${
          r.scansAlreadyQueued ? `; ${r.scansAlreadyQueued} already queued` : ""
        }.`,
      });
      refetch();
    },
    onError: (e) => toast({ title: "Delete failed", description: (e as Error).message, variant: "destructive" }),
  });

  return (
    <div className="h-full overflow-auto">
      <div className="container mx-auto p-3 md:p-6 max-w-5xl">
        <div className="mb-6">
          <h1 className="text-3xl font-bold mb-2">Imageless Posts</h1>
          <p className="text-muted-foreground text-lg">
            Instagram posts saved without any images.
          </p>
        </div>

        <Button onClick={() => refetch()} disabled={isFetching} data-testid="button-query-imageless-posts">
          {isFetching ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Search className="h-4 w-4 mr-2" />}
          Query
        </Button>
        <Button
          variant="destructive"
          className="ml-2"
          onClick={() => setConfirming(true)}
          disabled={deleteAndScan.isPending}
          data-testid="button-delete-imageless-posts"
        >
          {deleteAndScan.isPending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Trash2 className="h-4 w-4 mr-2" />}
          Delete all &amp; scan accounts
        </Button>

        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title="Delete every post with no images?"
          description="Every post with 0 images is permanently deleted, and a full scan is queued for each Instagram account that had one, so the posts can be re-imported with their images."
          confirmLabel="Delete & scan"
          variant="destructive"
          onConfirm={() => deleteAndScan.mutate()}
        />

        {error && <p className="mt-4 text-destructive">{(error as Error).message}</p>}

        {data && (
          <div className="mt-6">
            <p className="text-sm text-muted-foreground mb-2">
              {data.length} post{data.length === 1 ? "" : "s"} with no images
            </p>
            {data.length > 0 && (
              <div className="overflow-x-auto rounded-md border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/50 text-left">
                    <tr>
                      <th className="p-2 font-medium">Instagram ID</th>
                      <th className="p-2 font-medium">Post UUID</th>
                      <th className="p-2 font-medium">Account owner</th>
                      <th className="p-2 font-medium">Posted</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.map((post) => (
                      <tr key={post.id} className="border-t">
                        <td className="p-2 font-mono">{post.instagramPk ?? "—"}</td>
                        <td className="p-2 font-mono">
                          <Link
                            href={`/social-accounts/${post.socialAccountId}?postId=${post.id}`}
                            className="text-primary hover:underline"
                          >
                            {post.id}
                          </Link>
                          {post.isDeleted && <span className="ml-2 text-xs text-muted-foreground">(deleted)</span>}
                        </td>
                        <td className="p-2">
                          {post.ownerName ?? <span className="text-muted-foreground">No owner</span>}
                          <span className="ml-1 text-muted-foreground">@{post.username}</span>
                        </td>
                        <td className="p-2 whitespace-nowrap">
                          {post.postedAt ? new Date(post.postedAt).toLocaleDateString() : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
