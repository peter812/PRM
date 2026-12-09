import type { Express } from "express";
import { createServer, type Server } from "http";
import { registerRoutes as registerAuthSetup } from "./routes/auth-setup";
import { registerRoutes as registerPeopleGroups } from "./routes/people-groups";
import { registerRoutes as registerAddresses } from "./routes/addresses";
import { registerRoutes as registerSocialMedia } from "./routes/social-media";
import { registerCentrifugeRoutes } from "./routes/centrifuge";
import { registerRoutes as registerAiVector } from "./routes/ai-vector";
import { registerRoutes as registerAiProviders } from "./routes/ai-providers";
import { registerRoutes as registerFamily } from "./routes/family";
import { registerRoutes as registerMessages } from "./routes/messages";
import { registerRoutes as registerOsint } from "./routes/osint";
import { registerRoutes as registerInsights } from "./routes/insights";
import { registerRoutes as registerEvents } from "./routes/events";
import { registerRoutes as registerTps } from "./routes/tps";
import { registerMcp } from "./routes/mcp";
import { registerPendingImportsRoutes } from "./routes/pending-imports";
import { registerStories } from "./routes/stories";
import { registerTracking } from "./routes/tracking";
import { registerStoriesSetup } from "./routes/stories-setup";
import { registerAccountIssues } from "./routes/account-issues";
import { registerFaceReview } from "./routes/face-review";
import { registerFaces } from "./routes/faces";
import { registerConnections } from "./routes/connections";
import { registerRoutes as registerBackups } from "./routes/backups";
import { registerRoutes as registerDescribeMe } from "./routes/describe-me";
import { registerRoutes as registerDemosMap } from "./routes/demos-map";
import { registerRoutes as registerDemosWordCloud } from "./routes/demos-word-cloud";
import { registerRoutes as registerDemosImagelessPosts } from "./routes/demos-imageless-posts";
import { registerRoutes as registerDemosProfileImagesZip } from "./routes/demos-profile-images-zip";
import { registerRoutes as registerStats } from "./routes/stats";
import { registerRoutes as registerRosterImport } from "./routes/roster-import";
import { registerRoutes as registerReferences } from "./routes/references";
import { registerRoutes as registerRecog } from "./routes/recog";
import { registerSetupServicesRoutes } from "./routes/setup-services";
import { registerSummaryRoutes } from "./routes/summaries";
import { registerPromptRoutes } from "./routes/prompts";
import { registerRoutes as registerSearch } from "./routes/search";

export async function registerRoutes(app: Express): Promise<Server> {
  // Register sub-route modules.
  // IMPORTANT: registerAuthSetup MUST stay first — it installs the global
  // app.use("/api", ...) authentication gate that protects every /api route in
  // all modules registered after it (including family, which has no gate).
  registerAuthSetup(app);
  registerFamily(app);
  registerPeopleGroups(app);
  registerSearch(app);
  registerAddresses(app);
  registerSocialMedia(app);
  registerCentrifugeRoutes(app);
  // TPS, MCP and pending-imports use token auth (no browser session), so they MUST be registered
  // before registerMessages — that module mounts a catch-all router at
  // app.use("/api", ...) whose gate rejects any non-session request with 401
  // "Unauthorized", which would otherwise shadow every /api/v1/* route.
  registerTps(app);
  registerMcp(app);
  registerPendingImportsRoutes(app);
  registerStories(app);
  registerTracking(app);
  registerStoriesSetup(app);
  registerAccountIssues(app);
  registerFaceReview(app);
  registerFaces(app);
  registerConnections(app);
  registerAiVector(app);
  registerAiProviders(app);
  registerSummaryRoutes(app);
  registerPromptRoutes(app);
  registerMessages(app);
  registerOsint(app);
  registerInsights(app);
  registerEvents(app);
  registerBackups(app);
  registerDescribeMe(app);
  registerDemosMap(app);
  registerDemosWordCloud(app);
  registerDemosImagelessPosts(app);
  registerDemosProfileImagesZip(app);
  registerStats(app);
  registerRosterImport(app);
  registerReferences(app);
  registerRecog(app);
  registerSetupServicesRoutes(app);

  const httpServer = createServer(app);
  return httpServer;
}
