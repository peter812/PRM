import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  ChevronDown,
  ChevronRight,
  BookOpen,
  Key,
  Terminal,
  Database,
} from "lucide-react";
import { useState, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/copy-button";
import { SearchInput } from "@/components/search-input";
import { getApiDocsCategories, type Category } from "@/lib/api-docs-data";

export default function ApiDocs() {
  const [expandedEndpoints, setExpandedEndpoints] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>("all");
  const [isAuthExpanded, setIsAuthExpanded] = useState(false);

  const toggleEndpoint = (id: string) => {
    const newExpanded = new Set(expandedEndpoints);
    if (newExpanded.has(id)) {
      newExpanded.delete(id);
    } else {
      newExpanded.add(id);
    }
    setExpandedEndpoints(newExpanded);
  };

  const baseUrl = window.location.origin;

  const categories: Category[] = useMemo(() => getApiDocsCategories(baseUrl), [baseUrl]);

  // Search filtering logic
  const filteredCategories = useMemo(() => {
    return categories
      .map((category) => {
        if (selectedCategoryId !== "all" && category.id !== selectedCategoryId) {
          return { ...category, endpoints: [] };
        }

        const matchedEndpoints = category.endpoints.filter((ep) => {
          const matchStr = `${ep.method} ${ep.path} ${ep.summary} ${ep.description}`.toLowerCase();
          return matchStr.includes(searchQuery.toLowerCase());
        });

        return {
          ...category,
          endpoints: matchedEndpoints,
        };
      })
      .filter((category) => category.endpoints.length > 0);
  }, [categories, searchQuery, selectedCategoryId]);

  const totalEndpointsCount = useMemo(() => {
    return categories.reduce((sum, cat) => sum + cat.endpoints.length, 0);
  }, [categories]);

  const getMethodColor = (method: string) => {
    switch (method) {
      case "GET":
        return "bg-blue-500/10 text-blue-700 dark:text-blue-400 border-blue-500/20";
      case "POST":
        return "bg-green-500/10 text-green-700 dark:text-green-400 border-green-500/20";
      case "PATCH":
        return "bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/20";
      case "PUT":
        return "bg-purple-500/10 text-purple-700 dark:text-purple-400 border-purple-500/20";
      case "DELETE":
        return "bg-red-500/10 text-red-700 dark:text-red-400 border-red-500/20";
      default:
        return "bg-muted text-muted-foreground";
    }
  };

  return (
    <div className="flex flex-col h-full bg-background overflow-hidden">
      {/* Premium Header Banner */}
      <div className="relative overflow-hidden border-b bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 px-6 py-8 text-white">
        <div className="absolute inset-0 bg-[linear-gradient(to_right,#80808012_1px,transparent_1px),linear-gradient(to_bottom,#80808012_1px,transparent_1px)] bg-[size:24px_24px] opacity-20"></div>
        <div className="relative z-10 max-w-5xl flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold tracking-tight bg-gradient-to-r from-indigo-200 via-indigo-50 to-white bg-clip-text text-transparent flex items-center gap-3">
              <Terminal className="h-8 w-8 text-indigo-400" />
              PRM API Portal
            </h1>
            <p className="text-indigo-200/70 text-sm mt-1 max-w-xl">
              Build custom extensions, import pipelines, and automate integrations using our complete developer API reference guide.
            </p>
          </div>
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <span className="text-xs text-indigo-300 font-mono bg-indigo-500/10 border border-indigo-500/20 rounded px-2.5 py-1">
              Base URL: {baseUrl}
            </span>
            <CopyButton
              value={baseUrl}
              variant="secondary"
              size="sm"
              label="Copy URL"
              className="bg-indigo-650 text-white hover:bg-indigo-600 border-indigo-500/30"
            />
          </div>
        </div>
      </div>

      <div className="flex-1 flex overflow-hidden">
        {/* Left Sidebar Pane */}
        <aside className="w-80 border-r bg-card/45 flex flex-col flex-shrink-0 hidden md:flex">
          {/* Quick Search */}
          <div className="p-4 border-b flex-shrink-0">
            <SearchInput
              placeholder="Filter endpoints (e.g. /api/people)..."
              className="bg-background/50 focus-visible:ring-indigo-500"
              value={searchQuery}
              onChange={setSearchQuery}
            />
          </div>

          {/* Navigation Categories */}
          <div className="flex-1 overflow-y-auto p-3 space-y-1">
            <button
              onClick={() => setSelectedCategoryId("all")}
              className={`w-full flex items-center justify-between px-3 py-2 text-sm font-medium rounded-md transition-all ${
                selectedCategoryId === "all"
                  ? "bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 font-semibold"
                  : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
              }`}
            >
              <span className="flex items-center gap-2">
                <BookOpen className="h-4 w-4" />
                All Categories
              </span>
              <Badge variant="secondary" className="font-mono text-xs">
                {totalEndpointsCount}
              </Badge>
            </button>

            <div className="h-px bg-muted my-2" />

            {categories.map((category) => {
              const Icon = category.icon;
              return (
                <button
                  key={category.id}
                  onClick={() => setSelectedCategoryId(category.id)}
                  className={`w-full flex items-center justify-between px-3 py-2 text-sm font-medium rounded-md transition-all ${
                    selectedCategoryId === category.id
                      ? "bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 font-semibold"
                      : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Icon className="h-4 w-4" />
                    {category.name}
                  </span>
                  <Badge variant="outline" className="font-mono text-xs opacity-60">
                    {category.endpoints.length}
                  </Badge>
                </button>
              );
            })}
          </div>
        </aside>

        {/* Right Main Content Pane */}
        <main className="flex-1 flex flex-col overflow-hidden bg-muted/20">
          {/* Mobile view top filters */}
          <div className="p-4 border-b bg-background md:hidden flex flex-col gap-2">
            <SearchInput
              placeholder="Search endpoints..."
              containerClassName="w-full"
              className="bg-background/50"
              value={searchQuery}
              onChange={setSearchQuery}
            />
            <div className="flex gap-2 overflow-x-auto pb-1">
              <Button
                variant={selectedCategoryId === "all" ? "default" : "outline"}
                size="sm"
                className="rounded-full text-xs"
                onClick={() => setSelectedCategoryId("all")}
              >
                All
              </Button>
              {categories.map((cat) => (
                <Button
                  key={cat.id}
                  variant={selectedCategoryId === cat.id ? "default" : "outline"}
                  size="sm"
                  className="rounded-full text-xs whitespace-nowrap"
                  onClick={() => setSelectedCategoryId(cat.id)}
                >
                  {cat.name}
                </Button>
              ))}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-4 md:p-6 space-y-6 max-w-5xl w-full mx-auto">
            {/* Interactive Authentication Accordion Card */}
            <Card className="border-indigo-500/20 bg-gradient-to-b from-indigo-500/5 to-transparent hover-elevate">
              <button
                onClick={() => setIsAuthExpanded(!isAuthExpanded)}
                className="w-full p-4 flex items-center justify-between text-left"
              >
                <div className="flex items-center gap-3">
                  <Key className="h-5 w-5 text-indigo-500" />
                  <div>
                    <h3 className="text-md font-semibold text-foreground">Authentication Guide</h3>
                    <p className="text-xs text-muted-foreground">Learn how to authenticate requests via API Key or session cookies.</p>
                  </div>
                </div>
                {isAuthExpanded ? <ChevronDown className="h-5 w-5" /> : <ChevronRight className="h-5 w-5" />}
              </button>

              {isAuthExpanded && (
                <CardContent className="border-t pt-4 space-y-4 text-sm text-muted-foreground">
                  <p>
                    PRM enforces route validation to secure your local CRM database. When building script hooks, cron sync processes, or Chrome extensions, you must authenticate each query using one of two strategies:
                  </p>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="bg-card p-4 rounded border">
                      <h4 className="font-semibold text-foreground mb-1 flex items-center gap-1.5">
                        <Badge variant="outline">Recommended</Badge> API Keys
                      </h4>
                      <p className="text-xs leading-relaxed mb-3">
                        Generate permanent tokens in user settings. Include the raw token in the request headers with the key <code className="font-mono text-foreground font-semibold">X-API-Key</code>.
                      </p>
                      <pre className="font-mono text-xs bg-muted p-2.5 rounded overflow-x-auto text-foreground">
{`curl -H "X-API-Key: your_key_here" \\
  ${baseUrl}/api/people`}
                      </pre>
                    </div>

                    <div className="bg-card p-4 rounded border">
                      <h4 className="font-semibold text-foreground mb-1 flex items-center gap-1.5">
                        <Badge variant="outline">Web UI</Badge> Session Cookies
                      </h4>
                      <p className="text-xs leading-relaxed mb-3">
                        Web interface pages use server-signed cookies containing encrypted session states. Ensure you post your username and password to log in first.
                      </p>
                      <pre className="font-mono text-xs bg-muted p-2.5 rounded overflow-x-auto text-foreground">
{`POST /api/login
Content-Type: application/json

{ "username": "admin", "password": "..." }`}
                      </pre>
                    </div>
                  </div>
                </CardContent>
              )}
            </Card>

            {/* List filtered Categories and Endpoints */}
            {filteredCategories.length === 0 ? (
              <div className="text-center py-12 bg-card border rounded-lg">
                <Database className="h-12 w-12 mx-auto text-muted-foreground/50 mb-3" />
                <h3 className="text-lg font-medium text-foreground">No endpoints found</h3>
                <p className="text-sm text-muted-foreground mt-1">Try clearing your filters or typing another path search query.</p>
                <Button variant="outline" className="mt-4" onClick={() => { setSearchQuery(""); setSelectedCategoryId("all"); }}>
                  Reset Filters
                </Button>
              </div>
            ) : (
              filteredCategories.map((category) => (
                <div key={category.id} className="space-y-4">
                  <div className="flex items-center gap-2 pb-1 border-b">
                    <category.icon className="h-5 w-5 text-indigo-500 flex-shrink-0" />
                    <h2 className="text-xl font-bold tracking-tight text-foreground">{category.name}</h2>
                    <Badge variant="secondary" className="ml-2 font-mono text-xs">
                      {category.endpoints.length}
                    </Badge>
                  </div>
                  <p className="text-sm text-muted-foreground -mt-1 leading-relaxed">
                    {category.description}
                  </p>

                  <div className="space-y-3">
                    {category.endpoints.map((endpoint) => {
                      const isExpanded = expandedEndpoints.has(endpoint.id);
                      return (
                        <Card
                          key={endpoint.id}
                          className="overflow-hidden hover-elevate transition-all border-l-4"
                          style={{ borderLeftColor: endpoint.method === "GET" ? "#3b82f6" : endpoint.method === "POST" ? "#22c55e" : endpoint.method === "PATCH" ? "#f59e0b" : "#ef4444" }}
                        >
                          <button
                            onClick={() => toggleEndpoint(endpoint.id)}
                            className="w-full p-4 flex items-center justify-between text-left gap-4"
                          >
                            <div className="flex items-center gap-3 overflow-hidden flex-1">
                              <Badge className={`${getMethodColor(endpoint.method)} border font-mono font-bold flex-shrink-0`}>
                                {endpoint.method}
                              </Badge>
                              <code className="font-mono text-sm font-semibold text-foreground truncate select-all">
                                {endpoint.path}
                              </code>
                              <span className="text-sm text-muted-foreground truncate hidden sm:inline">
                                — {endpoint.summary}
                              </span>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="text-xs text-muted-foreground/60 hidden md:inline">
                                {isExpanded ? "Collapse" : "Expand"}
                              </span>
                              {isExpanded ? (
                                <ChevronDown className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                              ) : (
                                <ChevronRight className="h-4 w-4 text-muted-foreground flex-shrink-0" />
                              )}
                            </div>
                          </button>

                          {isExpanded && (
                            <div className="px-4 pb-4 space-y-4 border-t pt-4 bg-muted/5">
                              <div>
                                <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground/80 mb-1">Description</h4>
                                <p className="text-sm text-muted-foreground leading-relaxed">
                                  {endpoint.description}
                                </p>
                              </div>

                              {endpoint.queryParams && (
                                <div>
                                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground/80 mb-2">Query Parameters</h4>
                                  <div className="overflow-x-auto border rounded-md">
                                    <table className="w-full text-sm text-left border-collapse">
                                      <thead>
                                        <tr className="bg-muted/40 border-b">
                                          <th className="p-2 font-semibold">Parameter</th>
                                          <th className="p-2 font-semibold">Type</th>
                                          <th className="p-2 font-semibold">Requirement</th>
                                          <th className="p-2 font-semibold">Description</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {endpoint.queryParams.map((param) => (
                                          <tr key={param.name} className="border-b last:border-b-0 hover:bg-muted/20">
                                            <td className="p-2"><code className="font-mono text-xs bg-muted px-1.5 py-0.5 rounded">{param.name}</code></td>
                                            <td className="p-2 text-xs text-muted-foreground font-mono">{param.type}</td>
                                            <td className="p-2 text-xs">
                                              {param.required ? (
                                                <Badge variant="destructive" className="text-[10px] leading-3 px-1 py-0 font-normal">Required</Badge>
                                              ) : (
                                                <Badge variant="secondary" className="text-[10px] leading-3 px-1 py-0 font-normal">Optional</Badge>
                                              )}
                                            </td>
                                            <td className="p-2 text-xs text-muted-foreground">{param.description}</td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                </div>
                              )}

                              {endpoint.body && (
                                <div>
                                  <div className="flex items-center justify-between mb-1.5">
                                    <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground/80">Request Body</h4>
                                    <CopyButton
                                      value={endpoint.body}
                                      variant="ghost"
                                      size="sm"
                                      label="Copy"
                                      className="h-7 px-2 hover:bg-muted"
                                    />
                                  </div>
                                  <pre className="font-mono text-xs bg-slate-950 text-slate-100 p-4 rounded-md overflow-x-auto border border-slate-800">
                                    {endpoint.body}
                                  </pre>
                                </div>
                              )}

                              <div>
                                <div className="flex items-center justify-between mb-1.5">
                                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground/80">Expected Response</h4>
                                  <CopyButton
                                    value={endpoint.response}
                                    variant="ghost"
                                    size="sm"
                                    label="Copy"
                                    className="h-7 px-2 hover:bg-muted"
                                  />
                                </div>
                                <pre className="font-mono text-xs bg-slate-950 text-slate-100 p-4 rounded-md overflow-x-auto border border-slate-800">
                                  {endpoint.response}
                                </pre>
                              </div>

                              {endpoint.example && (
                                <div>
                                  <div className="flex items-center justify-between mb-1.5">
                                    <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground/80">Fetch Integration Example</h4>
                                    <CopyButton
                                      value={endpoint.example}
                                      variant="ghost"
                                      size="sm"
                                      label="Copy"
                                      className="h-7 px-2 hover:bg-muted"
                                    />
                                  </div>
                                  <pre className="font-mono text-xs bg-slate-950 text-slate-100 p-4 rounded-md overflow-x-auto border border-slate-800">
                                    {endpoint.example}
                                  </pre>
                                </div>
                              )}
                            </div>
                          )}
                        </Card>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
