/**
 * Builds a plain-text email (RFC 5322 + MIME) ready to hand to SMTP.
 * Everything that goes into a header is checked for line breaks, so a
 * recipient, name or subject can't smuggle in extra headers.
 */

const encoder = new TextEncoder();

export const LIMITS = {
  recipients: 25,
  subjectChars: 300,
  bodyChars: 100_000,
  htmlChars: 100_000,
  attachments: 100,
  attachmentBytes: 25 * 1024 * 1024,
} as const;

export interface ComposeAttachment {
  filename?: string;
  content: Uint8Array;
  mimeType?: string;
  inline?: boolean;
}

export interface Address {
  name?: string;
  address: string;
}

const ADDR_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/;

function noBreaks(value: string, field: string) {
  if (/[\r\n\u0000]/.test(value)) throw new Error(`${field} can't contain line breaks`);
}

/** Parse "someone@example.com" or "Some One <someone@example.com>". */
export function parseAddress(input: string, field = "address"): Address {
  noBreaks(input, field);
  const s = input.trim();
  const angled = /^(.*)<([^<>]+)>$/.exec(s);
  let name: string | undefined;
  let address: string;
  if (angled) {
    name = angled[1].trim().replace(/^"(.*)"$/, "$1").trim() || undefined;
    address = angled[2].trim();
  } else {
    address = s;
  }
  if (!ADDR_RE.test(address) || address.length > 254) {
    throw new Error(`"${s.slice(0, 80)}" in ${field} isn't a valid email address`);
  }
  return { name, address };
}

/** RFC 2047 encoded-words for non-ASCII header text, split so no character is cut in half. */
export function encodeHeaderText(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const words: string[] = [];
  let chunk: number[] = [];
  const flush = () => {
    if (!chunk.length) return;
    words.push(`=?UTF-8?B?${btoa(String.fromCharCode(...chunk))}?=`);
    chunk = [];
  };
  for (const ch of value) {
    const bytes = encoder.encode(ch);
    if (chunk.length + bytes.length > 45) flush();
    chunk.push(...bytes);
  }
  flush();
  return words.join("\r\n ");
}

function formatAddress(a: Address): string {
  if (!a.name) return `<${a.address}>`;
  const name = /^[\x20-\x7e]*$/.test(a.name)
    ? `"${a.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
    : encodeHeaderText(a.name);
  return `${name} <${a.address}>`;
}

/** Quoted-printable over UTF-8, CRLF line ends, lines no longer than 76 characters. */
export function quotedPrintable(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const bytes = encoder.encode(line);
    let cur = "";
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      const last = i === bytes.length - 1;
      let piece: string;
      if ((b === 0x20 || b === 0x09) && !last) piece = String.fromCharCode(b);
      else if (b >= 0x21 && b <= 0x7e && b !== 0x3d) piece = String.fromCharCode(b);
      else piece = "=" + b.toString(16).toUpperCase().padStart(2, "0");
      // Keep multi-byte characters together on one line.
      let take = piece;
      if (b >= 0xc0) {
        let j = i + 1;
        while (j < bytes.length && (bytes[j] & 0xc0) === 0x80) {
          take += "=" + bytes[j].toString(16).toUpperCase().padStart(2, "0");
          j++;
        }
        i = j - 1;
      }
      if (cur.length + take.length > 75) {
        out.push(cur + "=");
        cur = "";
      }
      cur += take;
    }
    out.push(cur);
  }
  return out.join("\r\n");
}

export interface ComposeInput {
  from: Address;
  to: Address[];
  cc?: Address[];
  bcc?: Address[];
  subject: string;
  body: string;
  htmlBody?: string;
  attachments?: ComposeAttachment[];
  inReplyTo?: string;
  references?: string[];
  date?: Date;
  messageId?: string;
  /** Put a Bcc header in the message. Only for the copy saved in Sent, never for the copy that goes out. */
  bccHeader?: boolean;
  /** Drafts may omit recipients and subject. */
  draft?: boolean;
}

function messageIdToken(id: string, field: string): string {
  noBreaks(id, field);
  const t = id.trim();
  const inner = t.replace(/^<|>$/g, "");
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(inner)) throw new Error(`${field} "${t.slice(0, 80)}" isn't a valid message id`);
  return `<${inner}>`;
}

function rfc2822Date(d: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const p = (n: number) => String(n).padStart(2, "0");
  return `${days[d.getUTCDay()]}, ${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(
    d.getUTCMinutes(),
  )}:${p(d.getUTCSeconds())} +0000`;
}

export function newMessageId(domain: string): string {
  return `<${crypto.randomUUID()}@${domain}>`;
}

const MIME_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/;

function safeFilename(name: string | undefined, fallback: string): string {
  const raw = (name ?? fallback).trim() || fallback;
  noBreaks(raw, "filename");
  const cleaned = raw.replace(/[/\\]/g, "_").slice(0, 255);
  if (!cleaned) throw new Error("Attachment filename can't be empty");
  return cleaned;
}

function encodeFilename(name: string): string {
  if (/^[\x20-\x7e]*$/.test(name) && !/["\\]/.test(name)) return `"${name}"`;
  return `"${name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_")}"`;
}

export function base64Lines(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = btoa(bin);
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join("\r\n");
}

export function decodeBase64(value: string, field = "content_base64"): Uint8Array {
  const cleaned = value.replace(/\s+/g, "");
  if (!cleaned) throw new Error(`${field} is empty`);
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(cleaned)) throw new Error(`${field} isn't valid base64`);
  const std = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const bin = atob(std + "===".slice((std.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    throw new Error(`${field} isn't valid base64`);
  }
}

function textPart(body: string): string {
  return (
    "Content-Type: text/plain; charset=utf-8\r\n" +
    "Content-Transfer-Encoding: quoted-printable\r\n\r\n" +
    quotedPrintable(body)
  );
}

function htmlPart(html: string): string {
  return (
    "Content-Type: text/html; charset=utf-8\r\n" +
    "Content-Transfer-Encoding: quoted-printable\r\n\r\n" +
    quotedPrintable(html)
  );
}

function attachmentPart(a: ComposeAttachment, index: number): string {
  const filename = safeFilename(a.filename, `attachment-${index + 1}`);
  const mime = (a.mimeType ?? "application/octet-stream").trim() || "application/octet-stream";
  noBreaks(mime, "content_type");
  if (!MIME_TYPE.test(mime)) throw new Error(`"${mime.slice(0, 80)}" isn't a valid content type`);
  const disp = a.inline ? "inline" : "attachment";
  const cid = a.inline ? `\r\nContent-ID: <${filename.replace(/[^A-Za-z0-9._-]/g, "_")}>` : "";
  return (
    `Content-Type: ${mime}; name=${encodeFilename(filename)}\r\n` +
    "Content-Transfer-Encoding: base64\r\n" +
    `Content-Disposition: ${disp}; filename=${encodeFilename(filename)}${cid}\r\n\r\n` +
    base64Lines(a.content)
  );
}

function wrapMultipart(subtype: string, parts: string[]): { header: string; body: string } {
  const boundary = `=_sv_${crypto.randomUUID().replace(/-/g, "")}`;
  const body =
    parts.map((p) => `--${boundary}\r\n${p}`).join("\r\n") + `\r\n--${boundary}--\r\n`;
  return { header: `multipart/${subtype}; boundary="${boundary}"`, body };
}

function buildBody(m: ComposeInput): { contentType: string; encoding?: string; body: string } {
  const attachments = m.attachments ?? [];
  if (attachments.length > LIMITS.attachments) throw new Error(`At most ${LIMITS.attachments} attachments`);
  let total = 0;
  for (const a of attachments) {
    total += a.content.byteLength;
    if (total > LIMITS.attachmentBytes) throw new Error("Attachments are larger than 25 MB together");
  }
  const html = m.htmlBody;
  const text = m.body ?? "";
  let core: { contentType: string; encoding?: string; body: string };
  if (html) {
    const alt = wrapMultipart("alternative", [textPart(text), htmlPart(html)]);
    core = { contentType: alt.header, body: alt.body };
  } else {
    core = { contentType: "text/plain; charset=utf-8", encoding: "quoted-printable", body: quotedPrintable(text) };
  }
  if (!attachments.length) return core;
  const mixedParts = [
    core.encoding
      ? `Content-Type: ${core.contentType}\r\nContent-Transfer-Encoding: ${core.encoding}\r\n\r\n${core.body}`
      : `Content-Type: ${core.contentType}\r\n\r\n${core.body}`,
    ...attachments.map((a, i) => attachmentPart(a, i)),
  ];
  const mixed = wrapMultipart("mixed", mixedParts);
  return { contentType: mixed.header, body: mixed.body };
}

/** Returns the full message text (headers + body), CRLF line ends, without SMTP dot-stuffing. */
export function composeMessage(m: ComposeInput): { raw: string; messageId: string } {
  const to = m.to ?? [];
  const cc = m.cc ?? [];
  const bcc = m.bcc ?? [];
  if (!m.draft && !to.length) throw new Error("Add at least one address in to");
  if (to.length + cc.length + bcc.length > LIMITS.recipients) {
    throw new Error(`At most ${LIMITS.recipients} recipients in one message`);
  }
  noBreaks(m.subject, "subject");
  if (m.subject.length > LIMITS.subjectChars) throw new Error(`The subject is longer than ${LIMITS.subjectChars} characters`);
  if (m.body.length > LIMITS.bodyChars) throw new Error(`The body is longer than ${LIMITS.bodyChars} characters`);
  if (m.htmlBody && m.htmlBody.length > LIMITS.htmlChars) {
    throw new Error(`The HTML body is longer than ${LIMITS.htmlChars} characters`);
  }
  if (m.from.name) noBreaks(m.from.name, "from name");

  const domain = m.from.address.split("@")[1];
  const messageId = m.messageId ? messageIdToken(m.messageId, "message id") : newMessageId(domain);
  const headers: string[] = [`From: ${formatAddress(m.from)}`];
  if (to.length) headers.push(`To: ${to.map(formatAddress).join(",\r\n ")}`);
  if (cc.length) headers.push(`Cc: ${cc.map(formatAddress).join(",\r\n ")}`);
  if ((m.bccHeader || m.draft) && bcc.length) headers.push(`Bcc: ${bcc.map(formatAddress).join(",\r\n ")}`);
  headers.push(
    `Subject: ${encodeHeaderText(m.subject)}`,
    `Date: ${rfc2822Date(m.date ?? new Date())}`,
    `Message-ID: ${messageId}`,
  );
  if (m.inReplyTo) {
    const irt = messageIdToken(m.inReplyTo, "in_reply_to");
    headers.push(`In-Reply-To: ${irt}`);
    const refs = (m.references ?? []).map((r) => messageIdToken(r, "references"));
    if (!refs.includes(irt)) refs.push(irt);
    headers.push(`References: ${refs.slice(-20).join("\r\n ")}`);
  }
  const built = buildBody(m);
  headers.push("MIME-Version: 1.0", `Content-Type: ${built.contentType}`);
  if (built.encoding) headers.push(`Content-Transfer-Encoding: ${built.encoding}`);
  return { raw: headers.join("\r\n") + "\r\n\r\n" + built.body + (built.body.endsWith("\r\n") ? "" : "\r\n"), messageId };
}

/** Split a References header value into message ids. */
export function splitMessageIds(value: string | undefined): string[] {
  if (!value) return [];
  return (value.match(/<[^<>\s]+@[^<>\s]+>/g) ?? []).slice(-20);
}
