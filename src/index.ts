import OAuthProvider, {
  AuthorizationError,
  CimdFetchError,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { connect } from "cloudflare:sockets";
import type { ByteStream } from "./imap";
import type { SmtpStream } from "./smtp";
import type { MailConfig } from "./mail";
import { type LegacyEnv, type ResolvedAccount, loadAccounts } from "./accounts";
import { type MailAccount, buildServer } from "./server";
import { resolveMailCache, type CacheStore } from "./cache";

export interface Env {
  OAUTH_KV: KVNamespace;
  /** Optional dedicated cache for folder indexes and parsed messages. Falls back to OAUTH_KV. */
  MAIL_CACHE?: KVNamespace;
  /** Secrets (set with `wrangler secret put`). */
  ICLOUD_USERNAME: string;
  ICLOUD_APP_PASSWORD: string;
  OWNER_PASSPHRASE: string;
  /** Plain settings from wrangler.jsonc. */
  MAIL_DOMAIN: string;
  IMAP_HOST?: string;
  IMAP_PORT?: string;
  /** Sending: the from address (empty turns sending off), display name, and iCloud SMTP server. */
  SEND_FROM?: string;
  SEND_FROM_NAME?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  /** Optional: SMTP sign-in name if it isn't the iCloud username with @icloud.com added. */
  SMTP_USERNAME?: string;
  /** Folder that keeps a copy of each sent message. Empty turns the copy off. Default "Sent Messages". */
  SENT_FOLDER?: string;
  /** Optional: name sent in the SMTP greeting. Default "[127.0.0.1]", the form mail apps use. */
  SMTP_HELO?: string;
  /** Short name and label for the original iCloud account. Defaults "main" and "<domain> (iCloud)". */
  PRIMARY_ACCOUNT?: string;
  PRIMARY_LABEL?: string;
  /** More accounts: secrets named ACCOUNT_<ID>, each a JSON object (see src/accounts.ts). */
  [key: `ACCOUNT_${string}`]: string | undefined;
  OAUTH_PROVIDER: import("@cloudflare/workers-oauth-provider").OAuthHelpers;
}

// The scope keeps its original name so connectors that are already signed in keep working.
const SCOPE = "mail:read";

const isLocal = (host: string) => host === "127.0.0.1" || host === "localhost";

function tcp(host: string, port: number, mode: "on" | "off" | "starttls") {
  return connect({ hostname: host, port }, { secureTransport: mode, allowHalfOpen: false });
}

function sendConfig(a: ResolvedAccount, helo?: string): MailConfig["send"] {
  if (!a.sendFrom) return undefined;
  const host = a.smtpHost;
  const port = a.smtpPort;
  const local = isLocal(host);
  const implicitTls = !local && port === 465;
  return {
    from: a.sendFrom,
    fromName: a.sendName,
    smtpUsername: a.smtpUsername,
    allowPlaintext: local,
    sentFolder: a.sentFolder,
    heloName: helo,
    implicitTls,
    icloudUsernameFallback: a.icloudStyleUsername === true,
    smtpConnector: async (): Promise<SmtpStream> => {
      // Local test servers have no real certificate, so they get a plain connection with no upgrade.
      const socket = tcp(host, port, local ? "off" : implicitTls ? "on" : "starttls");
      await socket.opened;
      if (local || implicitTls) return { readable: socket.readable, writable: socket.writable, close: () => socket.close() };
      return {
        readable: socket.readable,
        writable: socket.writable,
        close: () => socket.close(),
        startTls: () => {
          const tls = socket.startTls();
          return { readable: tls.readable, writable: tls.writable, close: () => tls.close() };
        },
      };
    },
  };
}

function mailConfig(a: ResolvedAccount, helo: string | undefined, cache: MailConfig["cache"]): MailConfig {
  // Plain (unencrypted) connections are only for local testing against a server on this machine.
  // Deployed Workers can't reach localhost at all.
  const local = isLocal(a.imapHost);
  return {
    username: a.username,
    password: a.password,
    domain: a.domain,
    accountId: a.id,
    cache,
    connector: async (): Promise<ByteStream> => {
      const socket = tcp(a.imapHost, a.imapPort, local ? "off" : "on");
      await socket.opened;
      return { readable: socket.readable, writable: socket.writable, close: () => socket.close() };
    },
    send: sendConfig(a, helo),
  };
}

function accountSet(env: Env, ctx?: ExecutionContext): { accounts: MailAccount[]; problems: string[] } {
  const { accounts, problems } = loadAccounts(env as unknown as LegacyEnv & Record<string, unknown>);
  const helo = env.SMTP_HELO?.trim() || undefined;
  const cache = resolveMailCache(
    { MAIL_CACHE: env.MAIL_CACHE as CacheStore | undefined, OAUTH_KV: env.OAUTH_KV as CacheStore | undefined },
    ctx && ((work) => ctx.waitUntil(work)),
  );
  return {
    accounts: accounts.map((a) => ({ id: a.id, label: a.label, email: a.email, cfg: mailConfig(a, helo, cache) })),
    problems,
  };
}

/** The MCP endpoint. Reaching it requires a valid token issued by the sign-in page below. */
const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const auth = (ctx as unknown as { auth?: { scope: string[] } }).auth;
    if (!auth || !auth.scope.includes(SCOPE)) {
      return new Response("Forbidden", { status: 403 });
    }
    const { accounts, problems } = accountSet(env, ctx);
    if (!accounts.length) {
      return new Response("No mail account is set up yet", { status: 503 });
    }
    const server = buildServer(accounts, problems);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless: every request stands alone
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      ctx.waitUntil(server.close());
    }
  },
};

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(details: ConsentDescription, handle: string, accounts: { label: string; email: string; send: boolean }[], error?: string): string {
  const name = escape(details.clientName || "An app");
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : "This app registered itself, so its name isn't verified.";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Salata Mail: allow ${name}?</title>
<style>
body{font-family:-apple-system,system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1.25rem;color:#1a1a1a;line-height:1.45}
h1{font-size:1.3rem}input[type=password]{width:100%;padding:.6rem;font-size:1rem;box-sizing:border-box;margin:.4rem 0 1rem}
button{padding:.6rem 1.1rem;font-size:1rem;margin-right:.5rem;border-radius:.4rem;border:1px solid #888;background:#fff}
button[value=approve]{background:#1a1a1a;color:#fff;border-color:#1a1a1a}.err{color:#b00020}.warn{background:#fff4e5;padding:.6rem;border-radius:.4rem}
</style></head><body>
<h1>Allow ${name} to use your mail?</h1>
<p>${origin} Access goes to <strong>${escape(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? '<p class="warn">This sends access to an app on a computer. Continue only if you just started signing in from it.</p>' : ""}
<p>It can search and read mail in these accounts, and send from the ones marked. It can't delete, move or mark anything.</p>
<ul>${accounts.map((a) => `<li>${escape(a.label)} (${escape(a.email)})${a.send ? ", can send" : ""}</li>`).join("")}</ul>
${error ? `<p class="err">${escape(error)}</p>` : ""}
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<label for="pp">Owner passphrase</label>
<input id="pp" type="password" name="passphrase" autocomplete="current-password" required>
<button name="decision" value="approve">Allow</button><button name="decision" value="deny" formnovalidate>Deny</button>
</form></body></html>`;
}

async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

const MAX_FAILS_PER_HOUR = 5;

async function tooManyFails(env: Env, ip: string): Promise<boolean> {
  const n = Number((await env.OAUTH_KV.get(`signin-fail:${ip}`)) ?? 0);
  return n >= MAX_FAILS_PER_HOUR;
}

async function recordFail(env: Env, ip: string) {
  const key = `signin-fail:${ip}`;
  const n = Number((await env.OAUTH_KV.get(key)) ?? 0) + 1;
  await env.OAUTH_KV.put(key, String(n), { expirationTtl: 3600 });
}

function html(body: string, headers: Headers, status = 200) {
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(body, { status, headers });
}

const text = (message: string, status = 400) =>
  new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/** Everything that isn't the MCP endpoint or the OAuth endpoints: the sign-in page. */
const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/") return text("Salata Mail connector. Add this address with /mcp at the end in Claude or Grok.", 200);
    if (url.pathname !== "/authorize") return text("Not found", 404);
    if (!env.OWNER_PASSPHRASE || env.OWNER_PASSPHRASE.length < 12) {
      return text("Sign-in is switched off until an owner passphrase of 12+ characters is set.", 503);
    }
    const oauth = env.OAUTH_PROVIDER;
    try {
      if (request.method === "GET") {
        const authRequest = await oauth.parseAuthRequest(request);
        const details = await oauth.describeConsent(authRequest);
        const consent = await oauth.beginConsent(authRequest);
        const list = accountSet(env).accounts.map((a) => ({ label: a.label, email: a.email, send: !!a.cfg.send }));
        return html(page(details, consent.handle, list), consent.headers);
      }
      if (request.method !== "POST") return text("Method not allowed", 405);

      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      if (await tooManyFails(env, ip)) return text("Too many wrong passphrases. Try again in an hour.", 429);
      const passphrase = String(form.get("passphrase") ?? "");
      if (!(await sameSecret(passphrase, env.OWNER_PASSPHRASE))) {
        await recordFail(env, ip);
        return text("Wrong passphrase. Go back to the app and start the sign-in again.", 401);
      }
      const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: "owner",
        metadata: {},
        scope: [SCOPE],
        props: { userId: "owner" },
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError) return text(error.description ?? "This sign-in request isn't valid.");
      if (error instanceof CimdFetchError) return text("This app could not be verified.");
      throw error;
    }
  },
};

/** One provider per public origin, so the same code works on workers.dev and on a custom domain. */
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpHandler,
      defaultHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: [SCOPE, "offline_access"],
      requiredScopes: [SCOPE],
      clientIdMetadataDocumentEnabled: true,
      accessTokenTTL: 3600,
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: "Salata Mail" },
    });
    providers.set(origin, p);
  }
  return p;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const origin = new URL(request.url).origin.toLowerCase();
    return providerFor(origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
