import net from "node:net";
import { Duplex } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import PostalMime from "postal-mime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadAccounts, resolveAccount } from "../src/accounts";
import { MailConfig } from "../src/mail";
import { buildServer, MailAccount } from "../src/server";
import { SmtpClient } from "../src/smtp";
import { FakeMailbox, msg, sampleMailbox, startFakeImap } from "./fake-imap";
import { nodeSmtpConnector, startFakeSmtp } from "./fake-smtp";

const acct = (o: object) => JSON.stringify(o);

describe("account settings", () => {
  it("fills in the servers for known providers", () => {
    const g = resolveAccount("gmail", acct({ email: "me@gmail.com", password: "abcd efgh ijkl mnop" }));
    expect(g).toMatchObject({ imapHost: "imap.gmail.com", imapPort: 993, smtpHost: "smtp.gmail.com", smtpPort: 587, sentFolder: "", sendFrom: "me@gmail.com", username: "me@gmail.com", domain: "" });
    const y = resolveAccount("yahoo", acct({ provider: "yahoo", email: "me@yahoo.com", password: "x", label: "Yahoo" }));
    expect(y).toMatchObject({ imapHost: "imap.mail.yahoo.com", smtpHost: "smtp.mail.yahoo.com", sentFolder: "Sent", label: "Yahoo" });
    const i = resolveAccount("home", acct({ email: "me@icloud.com", password: "x" }));
    expect(i).toMatchObject({ imapHost: "imap.mail.me.com", sentFolder: "Sent Messages" });
  });

  it("takes any IMAP server by hand, and can be read-only", () => {
    const c = resolveAccount("work", acct({ provider: "imap", email: "a@b.co", password: "x", imap_host: "mail.b.co", send: false, only_domain: "B.co" }));
    expect(c).toMatchObject({ imapHost: "mail.b.co", sendFrom: "", domain: "b.co" });
    expect(() => resolveAccount("work", acct({ provider: "imap", email: "a@b.co", password: "x" }))).toThrow(/imap_host/);
  });

  it("explains that Microsoft accounts need OAuth", () => {
    expect(() => resolveAccount("ms", acct({ email: "me@outlook.com", password: "x" }))).toThrow(/Microsoft's own OAuth/);
    expect(() => resolveAccount("ms", acct({ provider: "office365", email: "me@company.com", password: "x" }))).toThrow(/OAuth/);
  });

  it("never repeats a password in an error", () => {
    let message = "";
    try {
      resolveAccount("bad", acct({ email: "not-an-address", password: "secret-pass-987" }));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/email/);
    expect(message).not.toMatch(/secret-pass-987/);
    expect(() => resolveAccount("bad", "{secret-pass-987")).toThrow(/isn't valid JSON/);
    expect(() => resolveAccount("bad", "{secret-pass-987")).not.toThrow(/secret-pass-987/);
  });

  it("keeps the original iCloud setup as the first account and adds the others", () => {
    const { accounts, problems } = loadAccounts({
      ICLOUD_USERNAME: "icloud.user",
      ICLOUD_APP_PASSWORD: "x",
      MAIL_DOMAIN: "salataventures.com",
      SEND_FROM: "gabriel@salataventures.com",
      PRIMARY_ACCOUNT: "salata",
      ACCOUNT_GMAIL: acct({ email: "me@gmail.com", password: "y" }),
      ACCOUNT_OUTLOOK: acct({ email: "me@outlook.com", password: "z" }),
      ACCOUNT_SALATA: acct({ email: "dup@gmail.com", password: "z" }),
      UNRELATED: "ignored",
    });
    expect(accounts.map((a) => a.id)).toEqual(["salata", "gmail"]);
    expect(accounts[0]).toMatchObject({ email: "gabriel@salataventures.com", domain: "salataventures.com", sentFolder: "Sent Messages", icloudStyleUsername: true });
    expect(problems.join("\n")).toMatch(/outlook: Outlook, Hotmail/);
    expect(problems.join("\n")).toMatch(/salata: the name is already used/);
  });

  it("works with only added accounts", () => {
    const { accounts } = loadAccounts({ ACCOUNT_YAHOO: acct({ email: "me@yahoo.com", password: "y" }) });
    expect(accounts.map((a) => a.id)).toEqual(["yahoo"]);
  });
});

describe("several accounts through the tools", () => {
  let work: FakeMailbox;
  let gmail: FakeMailbox;
  let imapWork: Awaited<ReturnType<typeof startFakeImap>>;
  let imapGmail: Awaited<ReturnType<typeof startFakeImap>>;
  let smtpWork: Awaited<ReturnType<typeof startFakeSmtp>>;
  let smtpGmail: Awaited<ReturnType<typeof startFakeSmtp>>;
  let client: Client;

  const connectorFor = (port: number) => async () => {
    const sock = net.connect(port, "127.0.0.1");
    await new Promise((r) => sock.once("connect", r));
    const web = Duplex.toWeb(sock) as unknown as { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
    return { ...web, close: () => void sock.destroy() };
  };

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { err: !!r.isError, text: r.content[0].text, json: r.isError ? null : JSON.parse(r.content[0].text) };
  };

  beforeAll(async () => {
    work = sampleMailbox();
    gmail = {
      user: "me@gmail.com",
      pass: "gmail-app-pass",
      folders: {
        INBOX: [
          msg(501, { From: "Mom <mom@example.com>", To: "me@gmail.com", Subject: "Dinner Sunday", Date: "Fri, 18 Dec 2026 09:00:00 -0700", "Message-ID": "<g1@example.com>" }, "Are you coming?"),
        ],
        "[Gmail]/Sent Mail": [],
      },
    };
    imapWork = await startFakeImap(work);
    imapGmail = await startFakeImap(gmail);
    smtpWork = await startFakeSmtp({ user: `${work.user}@icloud.com`, pass: work.pass });
    smtpGmail = await startFakeSmtp({ user: "me@gmail.com", pass: "gmail-app-pass" });
    const workCfg: MailConfig = {
      connector: connectorFor(imapWork.port),
      username: work.user,
      password: work.pass,
      domain: "salataventures.com",
      send: { smtpConnector: nodeSmtpConnector(smtpWork.port), from: "gabriel@salataventures.com", fromName: "Gabriel Salata", sentFolder: "Sent Messages" },
    };
    const gmailCfg: MailConfig = {
      connector: connectorFor(imapGmail.port),
      username: "me@gmail.com",
      password: "gmail-app-pass",
      domain: "",
      send: { smtpConnector: nodeSmtpConnector(smtpGmail.port), from: "me@gmail.com", sentFolder: "", icloudUsernameFallback: false },
    };
    const accounts: MailAccount[] = [
      { id: "salata", label: "Salata Ventures", email: "gabriel@salataventures.com", cfg: workCfg },
      { id: "gmail", label: "Personal Gmail", email: "me@gmail.com", cfg: gmailCfg },
    ];
    const server = buildServer(accounts, ["Account ms: Outlook, Hotmail and Microsoft 365 only allow sign-in through Microsoft's own OAuth"]);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
  });

  afterAll(async () => {
    await client.close();
    imapWork.close();
    imapGmail.close();
    smtpWork.close();
    smtpGmail.close();
  });

  it("lists the accounts, which can send, and any that didn't load", async () => {
    const r = await call("list_accounts");
    expect(r.json.default_account).toBe("salata");
    expect(r.json.accounts).toEqual([
      { account: "salata", label: "Salata Ventures", email: "gabriel@salataventures.com", can_send: true, sends_from: "gabriel@salataventures.com", only_shows_mail_for: "salataventures.com" },
      { account: "gmail", label: "Personal Gmail", email: "me@gmail.com", can_send: true, sends_from: "me@gmail.com" },
    ]);
    expect(r.json.accounts_not_loaded[0]).toMatch(/Microsoft/);
    const tools = (await client.listTools()).tools;
    const search = tools.find((t) => t.name === "search_mail")!;
    expect(JSON.stringify(search.inputSchema)).toMatch(/Personal Gmail/);
  });

  it("reads the default account with its business-only filter, and the other account in full", async () => {
    const def = await call("search_mail");
    expect(def.json.account).toBe("salata");
    expect(def.json.messages.map((m: { uid: number }) => m.uid)).not.toContain(102);
    const g = await call("search_mail", { account: "gmail" });
    expect(g.json.account).toBe("gmail");
    expect(g.json.messages.map((m: { subject: string }) => m.subject)).toEqual(["Dinner Sunday"]);
    const folders = await call("list_folders", { account: "GMAIL" });
    expect(folders.json.folders).toContain("[Gmail]/Sent Mail");
    const read = await call("read_message", { account: "gmail", uid: 501 });
    expect(read.json.body).toBe("Are you coming?");
  });

  it("sends from the chosen account with that account's own sign-in", async () => {
    const r = await call("send_mail", { account: "gmail", to: ["mom@example.com"], body: "Yes!", reply_to_uid: 501 });
    expect(r.err).toBe(false);
    expect(r.json).toMatchObject({ account: "gmail", from: "me@gmail.com", subject: "Re: Dinner Sunday" });
    expect("saved_to" in r.json).toBe(false); // Gmail files sent mail itself
    const got = smtpGmail.mail.at(-1)!;
    expect(got.from).toBe("me@gmail.com");
    const e = await PostalMime.parse(got.data);
    expect(e.inReplyTo).toBe("<g1@example.com>");
    expect(smtpWork.mail.length).toBe(0);
    expect(gmail.folders["[Gmail]/Sent Mail"].length).toBe(0);
  });

  it("sends from the default account when none is named", async () => {
    const r = await call("send_mail", { to: ["ana@example.com"], subject: "Hola", body: "Hola" });
    expect(r.json).toMatchObject({ account: "salata", from: "Gabriel Salata <gabriel@salataventures.com>", saved_to: "Sent Messages" });
    expect(smtpWork.mail.at(-1)!.from).toBe("gabriel@salataventures.com");
  });

  it("refuses an account that doesn't exist", async () => {
    const r = await call("search_mail", { account: "yahoo" });
    expect(r.err).toBe(true);
    expect(r.text).toMatch(/No account named "yahoo". Accounts: salata, gmail/);
  });
});

describe("port 465 (encrypted from the start)", () => {
  it("signs in without STARTTLS on a connection that's already encrypted", async () => {
    const smtp = await startFakeSmtp({ user: "me@yahoo.com", pass: "p", offerStartTls: false });
    const c = new SmtpClient({ connector: nodeSmtpConnector(smtp.port), usernames: ["me@yahoo.com"], password: "p", heloName: "[127.0.0.1]", implicitTls: true });
    await c.connect();
    expect(await c.login()).toBe("me@yahoo.com");
    await c.quit();
    expect(smtp.log).not.toContain("STARTTLS");
    smtp.close();
  });
});
