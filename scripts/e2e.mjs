// Local end-to-end check: register, sign in, get a token, call every tool.
import crypto from "node:crypto";
const BASE = process.argv[2] ?? "http://127.0.0.1:8787";
const PASS = process.argv[3];
const b64url = (b) => Buffer.from(b).toString("base64url");
const redirect = "https://client.example/callback";

const reg = await (await fetch(`${BASE}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "E2E test", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code","refresh_token"], response_types: ["code"] }) })).json();
const verifier = b64url(crypto.randomBytes(32));
const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "s1", scope: "mail:read", resource: `${BASE}/mcp` });

async function startAuth() {
  const r = await fetch(`${BASE}/authorize?${q}`, { redirect: "manual" });
  const page = await r.text();
  const cookie = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const handle = /name="handle" value="([^"]+)"/.exec(page)?.[1];
  return { status: r.status, page, cookie, handle };
}
async function submit(a, passphrase) {
  return fetch(`${BASE}/authorize`, { method: "POST", redirect: "manual", headers: { cookie: a.cookie, "content-type": "application/x-www-form-urlencoded", origin: BASE },
    body: new URLSearchParams({ handle: a.handle, decision: "approve", passphrase }) });
}

const bad = await startAuth();
console.log("consent page:", bad.status, /Owner passphrase/.test(bad.page) ? "shows passphrase box" : bad.page.slice(0, 300));
console.log("wrong passphrase ->", (await submit(bad, "nope-nope-nope")).status);

const a = await startAuth();
const ok = await submit(a, PASS);
const loc = ok.headers.get("location");
console.log("right passphrase ->", ok.status, loc?.split("?")[0]);
const code = new URL(loc).searchParams.get("code");
const tok = await (await fetch(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: reg.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }) })).json();
console.log("token:", tok.access_token ? "issued, scope=" + tok.scope : JSON.stringify(tok));

let id = 0;
async function rpc(method, params) {
  const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { status: r.status, raw: t.slice(0, 300) }; }
}
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
console.log("server:", init.result?.serverInfo, "| instructions:", init.result?.instructions?.slice(0, 80));
const tools = await rpc("tools/list", {});
console.log("tools:", tools.result?.tools.map((t) => `${t.name}(readOnly=${t.annotations?.readOnlyHint}, destructive=${t.annotations?.destructiveHint})`).join(", "));
const call = async (name, args) => { const r = await rpc("tools/call", { name, arguments: args }); return r.result ? { err: !!r.result.isError, text: r.result.content[0].text } : r; };
const accts = await call("list_accounts", {});
console.log("list_accounts:", JSON.parse(accts.text).accounts.map((a) => `${a.account}${a.can_send ? "(send)" : ""}`).join(", "));
const other = await call("search_mail", { account: "local", limit: 5 });
console.log("search_mail account=local:", other.err ? other.text : JSON.parse(other.text).messages.map((m) => m.uid).join(","));
console.log("list_folders:", (await call("list_folders", {})).text.replace(/\s+/g, " "));
const s = await call("search_mail", { limit: 5 });
console.log("search_mail:", JSON.parse(s.text).messages.map((m) => `${m.uid} ${m.subject}`).join(" | "));
const chk = await call("check_inbox", { all_accounts: true });
console.log("check_inbox:", JSON.parse(chk.text).accounts.map((a) => a.error ?? a.folders.map((f) => `${f.folder} ${f.unread} unread`).join(", ")).join(" | "));
console.log("read_messages:", JSON.parse((await call("read_messages", { uids: [101, 102, 103] })).text).messages.map((m) => m.error ?? m.subject).join(" | "));
const th = await call("read_thread", { uid: 101 });
console.log("read_thread:", th.err ? th.text : JSON.parse(th.text).messages.map((m) => m.subject).join(" | "));
const rd = await call("read_message", { uid: 101 });
const m = JSON.parse(rd.text); console.log("read_message:", m.subject, "|", m.body.slice(0, 50), "|", m.attachments.map((x) => x.name));
console.log("read personal mail:", await call("read_message", { uid: 102 }));
const dh = JSON.parse((await call("read_message", { uid: 101, delivery_headers: true })).text);
console.log("delivery_headers:", Array.isArray(dh.delivery_headers) ? `${dh.delivery_headers.length} headers` : dh.delivery_headers);
if (process.argv[4] === "send") {
  const sent = await call("send_mail", { to: ["Ana <ana@example.com>"], subject: "Prueba de envío", body: "Hola,\nesto es una prueba." });
  console.log("send_mail:", sent.err ? sent.text : JSON.parse(sent.text));
  const rep = await call("send_mail", { to: ["client@example.com"], body: "Claro.", reply_to_uid: 101 });
  console.log("reply:", rep.err ? rep.text : JSON.parse(rep.text).subject);
  const sentBox = await call("search_mail", { folder: "Sent Messages", limit: 5 });
  console.log("Sent Messages now:", JSON.parse(sentBox.text).messages.map((m) => m.subject).join(" | "));
}
const noAuth = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
console.log("no token ->", noAuth.status);
