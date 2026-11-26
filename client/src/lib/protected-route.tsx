import { useAuth } from "@/hooks/use-auth";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Redirect, Route, useLocation } from "wouter";
import { useEffect, useState } from "react";
import { isNonHomePage, setStoredReturnTo, clearStoredReturnTo } from "@/lib/auth-redirect";
import { RouteSkeleton } from "@/components/route-skeleton";

export function ProtectedRoute({
  path,
  component: Component,
  nest,
}: {
  path: string;
  component: React.ComponentType<any>;
  nest?: boolean;
}) {
  const { user, isLoading } = useAuth();
  const [location] = useLocation();
  const [shouldRedirectToSso, setShouldRedirectToSso] = useState(false);

  const { data: ssoStatus, isLoading: ssoStatusLoading } = useQuery<{ enabled: number; autoSso: number }>({
    queryKey: ["/api/sso-config/status"],
    enabled: !user && !isLoading,
  });

  useEffect(() => {
    if (!user && !isLoading && ssoStatus?.enabled === 1 && ssoStatus?.autoSso === 1) {
      setShouldRedirectToSso(true);
      const currentPath = typeof window !== "undefined"
        ? `${window.location.pathname}${window.location.search}${window.location.hash}`
        : location;
      const isNonHome = typeof window !== "undefined"
        ? isNonHomePage(window.location.pathname)
        : isNonHomePage(location);

      if (isNonHome) {
        setStoredReturnTo(currentPath);
        window.location.href = `/api/sso/login?returnTo=${encodeURIComponent(currentPath)}`;
      } else {
        clearStoredReturnTo();
        window.location.href = "/api/sso/login";
      }
    }
  }, [user, isLoading, ssoStatus, location]);

  useEffect(() => {
    if (isLoading || user || ssoStatusLoading) return;
    if (ssoStatus?.enabled === 1 && ssoStatus?.autoSso === 1) return;

    const currentPath = typeof window !== "undefined"
      ? `${window.location.pathname}${window.location.search}${window.location.hash}`
      : location;
    const isNonHome = typeof window !== "undefined"
      ? isNonHomePage(window.location.pathname)
      : isNonHomePage(location);

    if (isNonHome) {
      setStoredReturnTo(currentPath);
    } else {
      clearStoredReturnTo();
    }
  }, [user, isLoading, ssoStatusLoading, ssoStatus, location]);

  if (isLoading || (!user && ssoStatusLoading)) {
    return (
      <Route path={path} nest={nest}>
        <RouteSkeleton
          fallback={
            <div className="flex items-center justify-center min-h-screen">
              <Loader2 className="h-8 w-8 animate-spin text-border" />
            </div>
          }
        />
      </Route>
    );
  }

  if (shouldRedirectToSso) {
    return (
      <Route path={path} nest={nest}>
        <div className="flex items-center justify-center min-h-screen">
          <Loader2 className="h-8 w-8 animate-spin text-border" />
        </div>
      </Route>
    );
  }

  if (!user) {
    const currentPath = typeof window !== "undefined"
      ? `${window.location.pathname}${window.location.search}${window.location.hash}`
      : location;
    const isNonHome = typeof window !== "undefined"
      ? isNonHomePage(window.location.pathname)
      : isNonHomePage(location);

    if (isNonHome) {
      return (
        <Route path={path} nest={nest}>
          <Redirect to={`~/auth?returnTo=${encodeURIComponent(currentPath)}`} />
        </Route>
      );
    }

    return (
      <Route path={path} nest={nest}>
        <Redirect to="~/auth" />
      </Route>
    );
  }

  return <Route path={path} nest={nest} component={Component} />;
}
