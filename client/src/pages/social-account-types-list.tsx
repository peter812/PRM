import { useQuery } from "@tanstack/react-query";
import { Card } from "@/components/ui/card";
import type { SocialAccountType } from "@shared/schema";

export default function SocialAccountTypesList() {
  const { data: types = [], isLoading } = useQuery<SocialAccountType[]>({
    queryKey: ["/api/social-account-types"],
  });

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6" data-testid="social-account-types-readonly">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Social Account Types</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Account types come from Centrifuge's protocol and can't be edited.
        </p>
      </div>

      {isLoading ? (
        <div className="text-sm text-muted-foreground">Loading...</div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {types.map((t) => (
            <Card key={t.id} className="p-4 flex items-center gap-3">
              <span
                className="w-4 h-4 rounded-full shrink-0 border"
                style={{ backgroundColor: t.color }}
              />
              <div className="min-w-0">
                <div className="font-medium truncate">{t.name}</div>
                <div className="text-xs text-muted-foreground font-mono truncate">{t.id}</div>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
