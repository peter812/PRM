import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Trash2, Image, Video, GalleryHorizontal } from "lucide-react";
import type { DeletedPostsStats } from "@shared/stats";
import { StatTile } from "@/components/stats/stat-tile";
import { StatsPage, StatSection, TILE_GRID } from "@/components/stats/stats-ui";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const COLUMNS = [
  { key: "posts", label: "Posts" },
  { key: "videos", label: "Videos" },
  { key: "carousels", label: "Carousels" },
  { key: "total", label: "Total" },
] as const;

export default function StatsDeletedPostsPage() {
  const { data, isLoading, isError } = useQuery<DeletedPostsStats>({ queryKey: ["/api/stats/deleted-posts"] });
  const year = data?.year ?? new Date().getFullYear();

  return (
    <StatsPage title="Deleted Posts" subtitle={`Posts that account checks found deleted in ${year}, by when the deletion was noticed.`} isError={isError}>
      <div className={TILE_GRID}>
        <StatTile testId="deleted-total" label={`Deleted in ${year}`} icon={Trash2} value={data?.counts.total} />
        <StatTile testId="deleted-posts" label="Posts" icon={Image} value={data?.counts.posts} />
        <StatTile testId="deleted-videos" label="Videos" icon={Video} value={data?.counts.videos} />
        <StatTile testId="deleted-carousels" label="Carousels" icon={GalleryHorizontal} value={data?.counts.carousels} />
      </div>

      <StatSection title="Most deleted posts" description={`Accounts that deleted the most in ${year}.`} loading={isLoading} testId="deleted-top-accounts">
        {data && data.topAccounts.length === 0 ? (
          <p className="text-sm text-muted-foreground">No deleted posts found this year.</p>
        ) : data && (
          <Table data-testid="table-deleted-top-accounts">
            <TableHeader>
              <TableRow>
                <TableHead>Account</TableHead>
                {COLUMNS.map((c) => <TableHead key={c.key} className="text-right">{c.label}</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.topAccounts.map((a) => (
                <TableRow key={a.id} data-testid={`row-deleted-account-${a.id}`}>
                  <TableCell>
                    <Link href={`~/social-accounts/${a.id}`} className="hover:underline">@{a.username}</Link>
                  </TableCell>
                  {COLUMNS.map((c) => (
                    <TableCell key={c.key} className={`text-right tabular-nums ${c.key === "total" ? "font-medium" : "text-muted-foreground"}`}>
                      {a[c.key].toLocaleString()}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </StatSection>
    </StatsPage>
  );
}
