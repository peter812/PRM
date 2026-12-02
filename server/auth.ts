import passport from "passport";
import { Strategy as LocalStrategy } from "passport-local";
import { Express } from "express";
import session from "express-session";
import crypto, { scrypt, randomBytes, timingSafeEqual } from "crypto";
import { promisify } from "util";
import { storage } from "./storage";
import { User as SelectUser, ExtensionSession } from "@shared/schema";
import { csrfOriginCheck } from "./middleware/csrf";

export type User = SelectUser;

declare global {
  namespace Express {
    interface User extends SelectUser {}
  }
}

/** Strip sensitive hash before sending a user object down to the client. */
export function publicUser(user: SelectUser): Omit<SelectUser, "password"> {
  const { password: _, ...safe } = user;
  return safe;
}

const scryptAsync = promisify(scrypt);

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const buf = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${buf.toString("hex")}.${salt}`;
}

async function comparePasswords(supplied: string, stored: string): Promise<boolean> {
  try {
    if (!stored || !stored.includes(".")) return false;
    const [hashed, salt] = stored.split(".");
    if (!hashed || !salt) return false;
    const hashedBuf = Buffer.from(hashed, "hex");
    const suppliedBuf = (await scryptAsync(supplied, salt, 64)) as Buffer;
    if (hashedBuf.length !== suppliedBuf.length) return false;
    return timingSafeEqual(hashedBuf, suppliedBuf);
  } catch {
    return false;
  }
}

export function setupAuth(app: Express) {
  const isProduction = process.env.NODE_ENV === "production";
  const defaultDevSecret = "prm-default-session-secret-change-in-prod";

  if (isProduction) {
    if (!process.env.SESSION_SECRET || !process.env.SESSION_SECRET.trim() || process.env.SESSION_SECRET === defaultDevSecret) {
      throw new Error("SESSION_SECRET must be set to a secure, unique value in production.");
    }
  }

  const sessionSecret = process.env.SESSION_SECRET || defaultDevSecret;
  const sessionSettings: session.SessionOptions = {
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    store: storage.sessionStore,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      maxAge: 30 * 24 * 60 * 60 * 1000,
    },
  };

  app.set("trust proxy", 1);
  app.use(session(sessionSettings));
  app.use(passport.initialize());
  app.use(passport.session());

  passport.use(
    new LocalStrategy(async (username, password, done) => {
      const user = await storage.getUserByUsername(username);
      if (!user || !(await comparePasswords(password, user.password))) {
        return done(null, false);
      } else {
        return done(null, user);
      }
    }),
  );

  passport.serializeUser((user, done) => done(null, user.id));
  passport.deserializeUser(async (id: number, done) => {
    try {
      const user = await storage.getUser(id);
      done(null, user || false);
    } catch (err) {
      done(err);
    }
  });

  // NOTE: There is intentionally no open "/api/register" endpoint. Account
  // creation goes through "/api/setup/initialize", which is guarded by the
  // isUserCreationAllowed / user-count check so accounts can only be created
  // during first-time setup or after an explicit database reset.

  app.post("/api/login", passport.authenticate("local"), (req, res) => {
    res.status(200).json(publicUser(req.user!));
  });

  app.post("/api/logout", csrfOriginCheck, (req, res, next) => {
    req.logout((err) => {
      if (err) return next(err);
      res.sendStatus(200);
    });
  });

  app.get("/api/user", (req, res) => {
    if (!req.isAuthenticated() || !req.user) return res.sendStatus(401);
    res.json(publicUser(req.user));
  });
}

/**
 * Express middleware that requires the request be authenticated.
 *
 * Honors the DISABLE_AUTH bypass flag set in server/index.ts: when
 * DISABLE_AUTH=true (and NODE_ENV is not "production"), the bypass middleware
 * populates req.user with a mock developer account, which causes
 * req.isAuthenticated() (Passport) to return true. The production guard means
 * this bypass never weakens auth in production. Do NOT remove this bypass option.
 */
export function requireAuth(
  req: import("express").Request,
  res: import("express").Response,
  next: import("express").NextFunction,
) {
  if (req.isAuthenticated()) return next();
  return res.status(401).json({ error: "Not authenticated" });
}


const INVALID_TOKEN_CACHE_TTL_MS = 60_000;
const INVALID_TOKEN_CACHE_MAX_SIZE = 500;
const invalidTokenCache = new Map<string, number>();
let hasLegacyExtensionSessions: boolean | null = null;

function cacheInvalidToken(suppliedHash: string, now: number): void {
  if (invalidTokenCache.size >= INVALID_TOKEN_CACHE_MAX_SIZE) {
    const oldestKey = invalidTokenCache.keys().next().value;
    if (oldestKey !== undefined) {
      invalidTokenCache.delete(oldestKey);
    }
  }
  invalidTokenCache.set(suppliedHash, now + INVALID_TOKEN_CACHE_TTL_MS);
}

/** Authenticate a Chrome extension token with SHA-256 (O(1)) and legacy scrypt fallback/migration. */
export async function authenticateExtensionToken(token: string): Promise<ExtensionSession | null> {
  if (!token) return null;
  try {
    const suppliedHash = crypto.createHash("sha256").update(token).digest("hex");
    const now = Date.now();
    const cachedExpiry = invalidTokenCache.get(suppliedHash);
    if (cachedExpiry !== undefined) {
      if (cachedExpiry > now) {
        return null;
      }
      invalidTokenCache.delete(suppliedHash);
    }

    const session = await storage.getExtensionSessionByToken(suppliedHash);
    if (session) {
      return session;
    }

    // Fallback and migration for legacy scrypt tokens (skip DB scan once known empty)
    if (hasLegacyExtensionSessions === false) {
      cacheInvalidToken(suppliedHash, now);
      return null;
    }

    const allSessions = await storage.getAllExtensionSessions();
    const legacySessions = allSessions.filter((s) => s.sessionToken.includes("."));
    hasLegacyExtensionSessions = legacySessions.length > 0;

    for (const s of legacySessions) {
      try {
        const [hashed, salt] = s.sessionToken.split(".");
        if (!hashed || !salt) continue;
        const hashedBuf = Buffer.from(hashed, "hex");
        const suppliedBuf = (await scryptAsync(token, salt, 64)) as Buffer;
        if (hashedBuf.length === suppliedBuf.length && timingSafeEqual(hashedBuf, suppliedBuf)) {
          // Migrate to SHA-256
          await storage.updateExtensionSessionToken(s.id, suppliedHash);
          s.sessionToken = suppliedHash; // Update local reference
          if (legacySessions.length === 1) {
            hasLegacyExtensionSessions = false;
          }
          return s;
        }
      } catch {
        continue;
      }
    }

    cacheInvalidToken(suppliedHash, now);
  } catch (error) {
    console.error("Error authenticating extension token:", error);
  }
  return null;
}
