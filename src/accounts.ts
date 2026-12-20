/**
 * Several mail accounts in one connector.
 *
 * The first account comes from the original settings (ICLOUD_USERNAME,
 * ICLOUD_APP_PASSWORD, MAIL_DOMAIN, SEND_FROM ...), so a connector set up
 * before version 3 keeps working exactly as it did.
 *
 * Every other account is one Cloudflare secret named ACCOUNT_<ID> holding a
 * small JSON object (scripts/add-account.sh writes it for you):
 *
 *   { "provider": "gmail", "email": "me@gmail.com", "password": "<app password>",
 *     "label": "Personal Gmail", "send": true }
 *
 * provider fills in the servers: icloud, gmail, yahoo, fastmail, or "imap" with
 * imap_host / smtp_host given by hand. Outlook, Hotmail and Microsoft 365 only
 * allow sign-in with Microsoft's own OAuth, so they can't be added this way.
 */

export interface AccountSpec {
  provider?: string;
  email: string;
  password: string;
  label?: string;
  /** IMAP sign-in name. Default: the email address. */
  username?: string;
  imap_host?: string;
  imap_port?: number;
  smtp_host?: string;
  smtp_port?: number;
  /** SMTP sign-in name. Default: username. */
  smtp_username?: string;
  /** Send from this account. Default true. */
  send?: boolean;
  /** Address mail is sent from. Default: email. */
  send_from?: string;
  send_name?: string;
  /** Folder that gets a copy of sent mail. Provider default; "" for none. */
  sent_folder?: string;
  /** Only show mail to, from or copied to this domain. Default: show all mail in the account. */
  only_domain?: string;
}

export interface ResolvedAccount {
  id: string;
  label: string;
  email: string;
  username: string;
  password: string;
  imapHost: string;
  imapPort: number;
  /** Empty when sending is off. */
  sendFrom: string;
  sendName?: string;
  smtpHost: string;
  smtpPort: number;
  smtpUsername?: string;
  sentFolder: string;
  domain: string;
  /** iCloud's own quirk: the IMAP name may be the bare part before @icloud.com. */
  icloudStyleUsername?: boolean;
}

interface Preset {
  imap: [string, number];
  smtp: [string, number];
  sent: string;
}

const PRESETS: Record<string, Preset> = {
  icloud: { imap: ["imap.mail.me.com", 993], smtp: ["smtp.mail.me.com", 587], sent: "Sent Messages" },
  // Gmail files sent mail in Sent by itself, so the connector adds no copy (it would show twice).
  gmail: { imap: ["imap.gmail.com", 993], smtp: ["smtp.gmail.com", 587], sent: "" },
  yahoo: { imap: ["imap.mail.yahoo.com", 993], smtp: ["smtp.mail.yahoo.com", 587], sent: "Sent" },
  aol: { imap: ["imap.aol.com", 993], smtp: ["smtp.aol.com", 587], sent: "Sent" },
  fastmail: { imap: ["imap.fastmail.com", 993], smtp: ["smtp.fastmail.com", 587], sent: "Sent" },
};

const MICROSOFT = /^(outlook|hotmail|live|msn|microsoft|office365|m365|exchange)$/i;
const MICROSOFT_DOMAINS = /@(outlook|hotmail|live|msn)\.[a-z.]+$/i;

export const ACCOUNT_SECRET = /^ACCOUNT_([A-Z0-9_]{1,40})$/;
const HOST = /^[a-z0-9.-]+$/i;

function guessProvider(email: string): string | undefined {
  const d = email.split("@")[1]?.toLowerCase() ?? "";
  if (/^(icloud|me|mac)\.com$/.test(d)) return "icloud";
  if (d === "gmail.com" || d === "googlemail.com") return "gmail";
  if (/^(yahoo|ymail)\./.test(d)) return "yahoo";
  if (d === "aol.com") return "aol";
  if (d.endsWith("fastmail.com")) return "fastmail";
  return undefined;
}

/** Turn one ACCOUNT_<ID> secret into a ready account, or explain what's wrong (never echoing the password). */
export function resolveAccount(id: string, json: string): ResolvedAccount {
  let spec: AccountSpec;
  try {
    spec = JSON.parse(json);
  } catch {
    throw new Error(`Account ${id}: its secret isn't valid JSON. Run scripts/add-account.sh again for it.`);
  }
  if (!spec || typeof spec !== "object") throw new Error(`Account ${id}: its secret isn't a JSON object`);
  const email = String(spec.email ?? "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`Account ${id}: "email" is missing or not an address`);
  if (!spec.password) throw new Error(`Account ${id}: "password" is missing`);
  const providerName = (spec.provider ?? guessProvider(email) ?? "imap").toLowerCase();
  if (MICROSOFT.test(providerName) || (!spec.imap_host && MICROSOFT_DOMAINS.test(email))) {
    throw new Error(
      `Account ${id}: Outlook, Hotmail and Microsoft 365 only allow sign-in through Microsoft's own OAuth, ` +
        "which this connector doesn't support yet. Remove this account.",
    );
  }
  const preset = PRESETS[providerName];
  if (!preset && providerName !== "imap") throw new Error(`Account ${id}: unknown provider "${providerName}"`);
  const imapHost = spec.imap_host ?? preset?.imap[0];
  const smtpHost = spec.smtp_host ?? preset?.smtp[0];
  if (!imapHost || !HOST.test(imapHost)) throw new Error(`Account ${id}: set "imap_host" for a custom IMAP account`);
  const sending = spec.send !== false;
  if (sending && (!smtpHost || !HOST.test(smtpHost))) throw new Error(`Account ${id}: set "smtp_host", or "send": false`);
  return {
    id,
    label: spec.label?.trim() || email,
    email,
    username: spec.username?.trim() || email,
    password: String(spec.password),
    imapHost,
    imapPort: Number(spec.imap_port ?? preset?.imap[1] ?? 993),
    sendFrom: sending ? (spec.send_from?.trim() || email) : "",
    sendName: spec.send_name?.trim() || undefined,
    smtpHost: smtpHost ?? "",
    smtpPort: Number(spec.smtp_port ?? preset?.smtp[1] ?? 587),
    smtpUsername: spec.smtp_username?.trim() || undefined,
    sentFolder: spec.sent_folder !== undefined ? spec.sent_folder.trim() : (preset?.sent ?? "Sent"),
    domain: (spec.only_domain ?? "").trim().toLowerCase(),
  };
}

export interface LegacyEnv {
  ICLOUD_USERNAME?: string;
  ICLOUD_APP_PASSWORD?: string;
  MAIL_DOMAIN?: string;
  IMAP_HOST?: string;
  IMAP_PORT?: string;
  SEND_FROM?: string;
  SEND_FROM_NAME?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USERNAME?: string;
  SENT_FOLDER?: string;
  PRIMARY_ACCOUNT?: string;
  PRIMARY_LABEL?: string;
}

export interface AccountList {
  accounts: ResolvedAccount[];
  /** Accounts whose secret couldn't be used, with the reason. */
  problems: string[];
}

/** All accounts: the original iCloud one first (if its secrets are set), then every ACCOUNT_<ID> secret. */
export function loadAccounts(env: LegacyEnv & Record<string, unknown>): AccountList {
  const accounts: ResolvedAccount[] = [];
  const problems: string[] = [];
  if (env.ICLOUD_USERNAME && env.ICLOUD_APP_PASSWORD) {
    const domain = (env.MAIL_DOMAIN ?? "").trim().toLowerCase();
    const sendFrom = (env.SEND_FROM ?? "").trim();
    accounts.push({
      id: (env.PRIMARY_ACCOUNT ?? "main").trim().toLowerCase() || "main",
      label: env.PRIMARY_LABEL?.trim() || (domain ? `${domain} (iCloud)` : "iCloud"),
      email: sendFrom || env.ICLOUD_USERNAME,
      username: env.ICLOUD_USERNAME,
      password: env.ICLOUD_APP_PASSWORD,
      imapHost: env.IMAP_HOST || "imap.mail.me.com",
      imapPort: Number(env.IMAP_PORT || 993),
      sendFrom,
      sendName: env.SEND_FROM_NAME?.trim() || undefined,
      smtpHost: env.SMTP_HOST || "smtp.mail.me.com",
      smtpPort: Number(env.SMTP_PORT || 587),
      smtpUsername: env.SMTP_USERNAME?.trim() || undefined,
      sentFolder: env.SENT_FOLDER === undefined ? "Sent Messages" : env.SENT_FOLDER.trim(),
      domain,
      icloudStyleUsername: true,
    });
  }
  const keys = Object.keys(env)
    .filter((k) => ACCOUNT_SECRET.test(k))
    .sort();
  for (const key of keys) {
    const id = ACCOUNT_SECRET.exec(key)![1].toLowerCase();
    if (accounts.some((a) => a.id === id)) {
      problems.push(`Account ${id}: the name is already used`);
      continue;
    }
    try {
      accounts.push(resolveAccount(id, String(env[key] ?? "")));
    } catch (e) {
      problems.push(e instanceof Error ? e.message : `Account ${id}: can't be used`);
    }
  }
  return { accounts, problems };
}
