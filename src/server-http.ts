// HTTP transport entry point. Boots an MCP server over Streamable HTTP behind
// auth, on Express so we can mount the MCP SDK's OAuth 2.1 authorization-server
// endpoints (required for claude.ai web + the Claude mobile app, whose custom
// connectors only support OAuth — no bearer-header field).
//
// Two auth paths, both accepted on /mcp:
//   1. Static bearer (MCP_AUTH_TOKEN) — for Claude Code (--header) and the
//      Claude Desktop mcp-remote bridge. Unchanged from before.
//   2. OAuth 2.1 + PKCE — for claude.ai web / mobile custom connectors. The
//      /authorize step is gated by AUTH_PASSWORD. See whoop/oauth_provider.ts.
//
// Env:
//   MCP_TRANSPORT=http        (required to select this transport)
//   MCP_AUTH_TOKEN=<≥32 char> (required; also the JWT signing secret)
//   AUTH_PASSWORD=<password>  (optional; enables the OAuth/web-connector path)
//   PUBLIC_URL=https://...    (optional; the server's public origin, used as the
//                              OAuth issuer. Defaults to http://localhost:<port>)
import express, { type NextFunction, type Request, type Response } from "express";
import { randomUUID, createHmac } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { WhoopClient } from "./whoop/client.js";
import { registerTools } from "./tools/register.js";
import { WhoopOAuthProvider } from "./whoop/oauth_provider.js";
import { CONSENT_FONT_PATH, renderConsentClosed, renderConsentForm, setConsentSecurityHeaders } from "./whoop/consent_page.js";
import { consentFont } from "./whoop/consent_font.js";
import { renderConnectPage, setConnectSecurityHeaders } from "./whoop/connect_page.js";
import { timezoneSettled } from "./whoop/init_timezone.js";
import { BUILD_ID } from "./build_info.js";
import { isObject } from "./lib/walk.js";
import { MCP_JSON_BODY_LIMIT } from "./lib/labs_upload.js";
import { mountAdminTokens, type AdminTokensOptions } from "./server-admin.js";
import { VERSION } from "./version.js";
import { FAVICON_PATH, TOTEM_LOGO_SVG, serverIdentity } from "./lib/brand.js";

export interface HttpServerOptions {
  /** Bearer token clients must present + JWT signing secret. Required, ≥32 chars. */
  authToken: string;
  port?: number;
  host?: string;
  /**
   * The token manager. When given, POST/GET /admin/tokens (gated by the static
   * MCP_AUTH_TOKEN) let `totem auth` push a new WHOOP login. See server-admin.ts.
   */
  tokens?: AdminTokensOptions["tokens"];
  installationId?: () => string | undefined;
}

// Workaround for @modelcontextprotocol/sdk 1.30.0: JSON responses leave a
// _streamMapping entry whose resolveJson closure retains the response body.
// send() removes the request mappings once all responses are ready, so only
// release JSON streams with no pending requests. Leave SSE streams alone.
// If the SDK changes these private fields, do nothing. The canary test flags
// when the SDK fixes the leak and this workaround can be removed.
export function releaseSettledJsonStreams(transport: StreamableHTTPServerTransport): number {
  const inner = (transport as unknown as { _webStandardTransport?: unknown })._webStandardTransport;
  if (!isObject(inner)) return 0;
  const streams = inner._streamMapping;
  const pending = inner._requestToStreamMapping;
  if (!(streams instanceof Map) || !(pending instanceof Map)) return 0;

  const live = new Set(pending.values());
  let released = 0;
  for (const [streamId, stream] of streams) {
    if (live.has(streamId) || !isObject(stream) || typeof stream.resolveJson !== "function") continue;
    streams.delete(streamId);
    released++;
  }
  return released;
}

/**
 * The port from PORT, then MCP_HTTP_PORT, then 3000. `||`, not `??`: a host
 * that injects PORT="" for an unset variable used to get Number("") = 0, a
 * random port nothing was pointed at (same reasoning as PUBLIC_URL below). A
 * value that isn't a port fails here with its name, not as a bare RangeError
 * from listen().
 */
export function resolvePort(env: Record<string, string | undefined>): number {
  const raw = env.PORT || env.MCP_HTTP_PORT || "3000";
  const port = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || port > 65535) {
    throw new Error(`Invalid port ${JSON.stringify(raw)} (from PORT / MCP_HTTP_PORT): expected a number from 0 to 65535.`);
  }
  return port;
}

export interface HttpServerHandle {
  /** The port actually bound (the OS picks one when 0 was requested). */
  port: number;
  /** Stop listening and wait for open connections to finish. */
  close(): Promise<void>;
}

/** Shortest MCP_AUTH_TOKEN the HTTP server accepts. */
export const MIN_AUTH_TOKEN_LENGTH = 32;

export async function startHttpServer(client: WhoopClient, opts: HttpServerOptions): Promise<HttpServerHandle> {
  // The token also keys the OAuth signing secret, and anyone can fetch material
  // signed with it (open client registration), so a short or hand-picked token
  // can be guessed offline. 32+ characters; the CLI generates 64 random hex.
  if (!opts.authToken || opts.authToken.length < MIN_AUTH_TOKEN_LENGTH) {
    throw new Error(
      `MCP_AUTH_TOKEN must be set and at least ${MIN_AUTH_TOKEN_LENGTH} characters (yours is ${opts.authToken ? opts.authToken.length : 0}). ` +
        "Generate one with `openssl rand -hex 32`, set it on the server, and update the clients that use it.",
    );
  }
  const port = opts.port ?? resolvePort(process.env);
  const host = opts.host ?? "0.0.0.0";
  const password = process.env.AUTH_PASSWORD ?? "";
  // `||` not `??`: an empty PUBLIC_URL (e.g. a host that injects "" for an unset
  // var, or the first-pass deploy on Railway/Cloud Run before the real URL
  // is known) must fall back to localhost, not become `new URL("")` → boot crash.
  const publicUrl = process.env.PUBLIC_URL || `http://localhost:${port}`;
  const oauthEnabled = password.length > 0;
  const resourceUrl = `${publicUrl.replace(/\/$/, "")}/mcp`;
  // Sign OAuth JWTs with a key DERIVED from MCP_AUTH_TOKEN, not the token itself
  // — so the long-lived static bearer and the JWT signing secret aren't the same
  // string in two roles (leaking one shouldn't let you forge the other).
  const signingSecret = createHmac("sha256", opts.authToken)
    .update("totem/oauth-jwt-signing/v1")
    .digest("hex");

  const provider = new WhoopOAuthProvider({
    signingSecret,
    password,
    staticToken: opts.authToken,
    resourceUrl,
  });

  // One McpServer + transport pair per active session (MCP spec: a server can't
  // be re-initialized once initialize() runs). Routed by mcp-session-id header.
  type Session = { server: McpServer; transport: StreamableHTTPServerTransport; lastSeen: number };
  const sessions = new Map<string, Session>();

  // transport.onclose is the only other reclaim path, and clients that never send
  // DELETE (scheduled/headless MCP clients, reconnects) never fire it — so without
  // this sweep the map grows one McpServer + full tool registration at a time
  // until the host OOMs. Seen in production on a 256 MB VM: ~3 days to SIGKILL.
  const SESSION_IDLE_MS = 30 * 60_000;
  const sweep = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, entry] of [...sessions]) {
      if (entry.lastSeen > cutoff) continue;
      sessions.delete(id);
      void entry.transport.close().catch(() => undefined);
    }
  }, 5 * 60_000);
  sweep.unref();

  // A session holds its own McpServer with every tool registered: ~2.7 MB of
  // heap each (measured, idle, after GC). The sweep above only bounds how long
  // one lives, not how many there are, so a client that re-initializes instead
  // of reusing its session id could still exhaust a small VM inside the idle
  // window. Past the cap the least recently used session is dropped; its client
  // gets 404 "Session not found" on its next call and re-initializes.
  const MAX_SESSIONS = 32;
  function evictLeastRecentlyUsed(): void {
    let oldest: [string, Session] | undefined;
    for (const candidate of sessions) {
      if (!oldest || candidate[1].lastSeen < oldest[1].lastSeen) oldest = candidate;
    }
    if (!oldest) return;
    sessions.delete(oldest[0]);
    void oldest[1].transport.close().catch(() => undefined);
  }

  async function createSession(): Promise<Session> {
    while (sessions.size >= MAX_SESSIONS) evictLeastRecentlyUsed();
    const newId = randomUUID();
    const newServer = new McpServer(serverIdentity(VERSION));
    registerTools(newServer, client);
    const newTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => newId,
      enableJsonResponse: true,
    });
    newTransport.onclose = (): void => {
      sessions.delete(newId);
    };
    await newServer.connect(newTransport as Parameters<typeof newServer.connect>[0]);
    const entry: Session = { server: newServer, transport: newTransport, lastSeen: Date.now() };
    sessions.set(newId, entry);
    return entry;
  }

  const app = express();
  app.disable("x-powered-by");
  // Behind Fly's reverse proxy the client IP is in X-Forwarded-For. Trust
  // exactly ONE hop (Fly's edge proxy) so express-rate-limit (used by the SDK's
  // OAuth endpoints) can identify clients. `true` (trust all) is rejected by
  // express-rate-limit as too permissive — clients could spoof X-Forwarded-For
  // — so we use the hop count instead.
  app.set("trust proxy", 1);

  // NOTE: anti-clickjacking headers (X-Frame-Options / CSP) are set ONLY on the
  // HTML consent page (see setConsentSecurityHeaders), NOT globally. Putting
  // document-level CSP + X-Frame-Options on the JSON metadata and /mcp API
  // responses makes Claude's connector reject the server with a "configuration
  // issue" at add-time — those headers protect HTML documents from clickjacking,
  // and have no meaning on a machine-consumed JSON API.

  // CORS — a browser-based MCP client (or the OAuth redirect dance) may hit this.
  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "authorization, content-type, mcp-session-id, mcp-protocol-version, last-event-id");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Expose-Headers", "mcp-session-id, www-authenticate");
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // Health probe — no auth. Container hosts (Fly/Docker HEALTHCHECK) hit this.
  app.get("/health", (_req, res) => {
    res.setHeader("x-totem-build", BUILD_ID);
    res.json({ status: "ok", build: BUILD_ID });
  });

  // The Connect page: a button or a copy-ready step for every app, filled in
  // with this server's address. Public, like /health: it shows nothing a
  // visitor doesn't already have. The bare address sends people there.
  app.get("/connect", (_req, res) => {
    setConnectSecurityHeaders(res);
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(renderConnectPage({ mcpUrl: resourceUrl }));
  });
  app.get("/", (_req, res) => { res.redirect(302, "/connect"); });

  // Login push from `totem auth` (static bearer only; see server-admin.ts).
  if (opts.tokens) {
    mountAdminTokens(app, { authToken: opts.authToken, tokens: opts.tokens, installationId: opts.installationId });
  }

  // OAuth 2.1 authorization-server endpoints: /.well-known/oauth-authorization-server,
  // /.well-known/oauth-protected-resource/mcp, /authorize, /token, /register, /revoke.
  //
  // resourceServerUrl MUST be the actual MCP endpoint (…/mcp), not the root.
  // Claude's connector validates that the protected-resource metadata's
  // `resource` matches the URL it's connecting to. If we let it default to the
  // issuer (root), Claude sees resource=https://host/ ≠ https://host/mcp and
  // refuses to connect. Setting it to /mcp also serves the metadata at the
  // RFC 9728 path-specific location /.well-known/oauth-protected-resource/mcp.
  const issuerUrl = new URL(publicUrl);
  const resourceServerUrl = new URL(resourceUrl);
  app.use(mcpAuthRouter({ provider, issuerUrl, resourceServerUrl }));

  // Brute-force guard for the password gate: this consent route is custom and
  // is NOT covered by the SDK's OAuth rate-limiter. Per-IP fixed window
  // (trust proxy=1 gives us the real client IP via req.ip).
  const consentHits = new Map<string, { count: number; resetAt: number }>();
  const CONSENT_MAX = 10;
  const CONSENT_WINDOW_MS = 15 * 60 * 1000;
  // Global failed-password ceiling — a backstop that does NOT depend on the
  // spoofable per-IP key (X-Forwarded-For). Counts wrong passwords across ALL
  // IPs and trips a site-wide cooldown, so a distributed / IP-rotating guesser
  // can't dilute the per-IP limiter.
  let globalFails = 0;
  let globalResetAt = 0;
  const GLOBAL_FAIL_MAX = 50;

  // The logo, as the pages' favicon (their CSP allows images from here only).
  app.get(FAVICON_PATH, (_req: Request, res: Response) => {
    res.setHeader("content-type", "image/svg+xml");
    res.setHeader("cache-control", "public, max-age=86400");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("content-security-policy", "default-src 'none'");
    res.end(TOTEM_LOGO_SVG);
  });

  // The consent page's typeface: one file, from this server, cacheable forever
  // (the page's CSP allows fonts from here and nowhere else). Without it the
  // page falls back to the system font.
  app.get(CONSENT_FONT_PATH, (_req: Request, res: Response) => {
    res.setHeader("content-type", "font/woff2");
    res.setHeader("cache-control", "public, max-age=31536000, immutable");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("cross-origin-resource-policy", "same-origin");
    res.end(consentFont());
  });

  // Password-gate handler for the /authorize step. The form rendered by
  // provider.authorize() POSTs here; we validate the password, mint an auth
  // code, and redirect back to the client.
  app.post("/oauth/consent", express.urlencoded({ extended: false }), (req: Request, res: Response) => {
    if (!oauthEnabled) {
      res.status(403).json({ error: "oauth_disabled", error_description: "AUTH_PASSWORD is not set on this server." });
      return;
    }
    const ip = req.ip ?? "unknown";
    const now = Date.now();
    // Global cooldown (IP-independent) — trips before the per-IP check.
    if (now > globalResetAt) { globalFails = 0; globalResetAt = now + CONSENT_WINDOW_MS; }
    if (globalFails >= GLOBAL_FAIL_MAX) {
      res.status(429).json({ error: "too_many_requests", error_description: "Too many failed attempts — wait 15 minutes." });
      return;
    }
    const hit = consentHits.get(ip);
    if (!hit || now > hit.resetAt) {
      consentHits.set(ip, { count: 1, resetAt: now + CONSENT_WINDOW_MS });
    } else if (++hit.count > CONSENT_MAX) {
      res.status(429).json({ error: "too_many_requests", error_description: "Too many attempts — wait 15 minutes." });
      return;
    }
    // This route is reachable without credentials, so take nothing about the
    // body on trust: it is undefined when the content type isn't a form, and a
    // repeated field arrives as an array. Either one used to throw (500, with a
    // stack trace outside NODE_ENV=production). Anything but a string is "".
    const form: unknown = req.body;
    const field = (name: string): string => {
      const value = isObject(form) ? form[name] : undefined;
      return typeof value === "string" ? value : "";
    };
    const fields = {
      clientId: field("client_id"),
      redirectUri: field("redirect_uri"),
      codeChallenge: field("code_challenge"),
      state: field("state"),
      scopes: field("scope"),
      resource: field("resource"),
    };
    // Deny needs no password: it only ever sends the client back, to an address
    // it registered, with "access_denied". With nowhere safe to send it, say so.
    if (field("decision") === "deny") {
      const back = provider.deny(fields);
      if (back) {
        res.redirect(302, back);
        return;
      }
      setConsentSecurityHeaders(res);
      res.setHeader("cache-control", "no-store");
      res.status(400).setHeader("content-type", "text/html; charset=utf-8");
      res.end(renderConsentClosed("Nothing was authorized."));
      return;
    }
    const password = field("password");
    const redirect = provider.consent({ ...fields, password });
    if (!redirect) {
      // Wrong password (or bad client) — re-render the form with an error. Only a
      // wrong password counts toward the global ceiling.
      if (!provider.checkPassword(password)) globalFails++;
      setConsentSecurityHeaders(res);
      res.setHeader("cache-control", "no-store");
      res.status(401).setHeader("content-type", "text/html; charset=utf-8");
      res.end(renderConsentForm({ ...fields, error: true, clientName: provider.registeredName(fields.clientId) }));
      return;
    }
    res.redirect(302, redirect);
  });

  // MCP endpoint — gated by OAuth token OR static bearer (provider.verifyAccessToken
  // accepts both). 401s carry a WWW-Authenticate pointing at the resource metadata
  // so OAuth clients can discover the authorization server.
  const bearer = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: `${publicUrl.replace(/\/$/, "")}/.well-known/oauth-protected-resource/mcp`,
  });

  const mcpHandler = async (req: Request, res: Response): Promise<void> => {
    try {
      const sessionIdHeader = req.headers["mcp-session-id"];
      const sid = typeof sessionIdHeader === "string" ? sessionIdHeader : undefined;
      const existing = sid ? sessions.get(sid) : undefined;
      // A session id we no longer hold (idle-swept or lost to a restart) must get
      // 404 per the MCP spec: that is the client's cue to re-initialize. Spinning up
      // a fresh uninitialized transport instead answers 400 "Server not initialized",
      // which clients treat as fatal and never recover from.
      if (sid && !existing) {
        res.status(404).json({
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found" },
          id: null,
        });
        return;
      }
      // Without a session id only an initialize POST may create a session;
      // anything else would build an unreachable McpServer that lingers until the sweep.
      const body: unknown = req.body;
      if (!sid && !(req.method === "POST" && (Array.isArray(body) ? body.some(isInitializeRequest) : isInitializeRequest(body)))) {
        res.status(400).json({ jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: No valid session ID provided" }, id: null });
        return;
      }
      // Hold the first requests after a cold start (bounded, then a no-op) until
      // the member's timezone has been read from their profile: this host's
      // clock is UTC, and a tool that ran first would report the UTC day.
      await timezoneSettled();
      const session = existing ?? (await createSession());
      session.lastSeen = Date.now();
      try {
        await session.transport.handleRequest(req, res, req.body);
      } finally {
        releaseSettledJsonStreams(session.transport);
        // An initialize the transport turned down (wrong Accept header, bad
        // protocol version header) never assigns the session id, so no client
        // can ever address this session: drop it now, not at the idle sweep.
        if (!existing && session.transport.sessionId === undefined) {
          void session.transport.close().catch(() => undefined);
        }
      }
    } catch (err) {
      console.error("[totem] request error:", err);
      if (!res.headersSent) res.status(500).json({ error: "internal server error" });
    }
  };

  // GET /mcp is the long-lived server→client event stream; tracked so shutdown can end it.
  const eventStreams = new Set<Response>();
  app.post("/mcp", bearer, express.json({ limit: MCP_JSON_BODY_LIMIT }), (req, res) => void mcpHandler(req, res));
  app.get("/mcp", bearer, (req, res) => {
    eventStreams.add(res);
    res.on("close", () => eventStreams.delete(res));
    void mcpHandler(req, res);
  });
  app.delete("/mcp", bearer, (req, res) => void mcpHandler(req, res));

  // Last-resort error handler. Express's default answers with an HTML page that
  // includes the stack trace (file paths) unless NODE_ENV=production; an MCP
  // client can't read HTML either. Body-parser failures carry their own 4xx.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const claimed = isObject(err) && typeof err.status === "number" ? err.status : 500;
    const status = claimed >= 400 && claimed < 500 ? claimed : 500;
    const badJson = isObject(err) && err.type === "entity.parse.failed";
    if (status === 500) console.error("[totem] request error:", err);
    const message = badJson ? "Parse error: the request body is not valid JSON"
      : status === 413 ? "Request body too large"
      : status === 500 ? "Internal server error"
      : "Bad request";
    res.status(status).json({ jsonrpc: "2.0", error: { code: badJson ? -32700 : status === 500 ? -32603 : -32600, message }, id: null });
  });

  // Express 5 hands a failed listen (EADDRINUSE, EACCES) to this same callback as
  // its argument. Ignoring it logged "listening on …" for a server that never
  // bound, and the process then exited 0 with nothing to keep it alive.
  const httpServer = await new Promise<Server>((resolve, reject) => {
    const server = app.listen(port, host, (error?: Error) => {
      if (!error) return resolve(server);
      const code = (error as NodeJS.ErrnoException).code;
      reject(code === "EADDRINUSE"
        ? new Error(`Port ${port} on ${host} is already in use — is another totem server running? Set PORT to a free port.`, { cause: error })
        : error);
    });
  }).catch((error: unknown) => {
    clearInterval(sweep);
    throw error;
  });
  const boundPort = (httpServer.address() as AddressInfo).port;
  console.error(`[totem] listening on ${publicUrl} (bound ${host}:${boundPort})`);
  console.error(`[totem] health: GET /health`);
  console.error(`[totem] auth: static bearer (MCP_AUTH_TOKEN)${oauthEnabled ? " + OAuth (web/mobile connectors)" : " — OAuth disabled (set AUTH_PASSWORD to enable)"}`);

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= new Promise<void>((resolve) => {
      clearInterval(sweep);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      httpServer.close(() => resolve());
      // close() waits for every connection, and each connected client holds an
      // event stream open for good — so a SIGTERM with anyone connected sat out
      // the 5s grace and exited 1. End the streams; requests in flight finish.
      for (const stream of eventStreams) stream.destroy();
    });
    return closing;
  };
  const onSignal = (): void => {
    void close().then(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return { port: boundPort, close };
}
