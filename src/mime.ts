/**
 * MIME helpers for reading one attachment without downloading the whole message.
 *
 * BODYSTRUCTURE tells us each part's IMAP section number, encoding and filename
 * (including RFC 2231 continuations). The matching BODY.PEEK[section] fetch
 * returns that part still transfer-encoded.
 */

export interface BodyPart {
  part: string;
  type: string;
  subtype: string;
  mimeType: string;
  params: Record<string, string>;
  encoding: string;
  size: number;
  disposition?: string;
  dispositionParams: Record<string, string>;
  filename?: string;
  children?: BodyPart[];
}

export interface AttachmentPart {
  index: number;
  part: string;
  name: string;
  type: string;
  encoding: string;
  size: number;
  inline: boolean;
}

type Tok =
  | { t: "nil" }
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "list"; v: Tok[] };

function tokenizeStructure(input: string): Tok {
  let i = 0;
  const skip = () => {
    while (i < input.length && (input[i] === " " || input[i] === "\r" || input[i] === "\n")) i++;
  };
  const parse = (): Tok => {
    skip();
    if (i >= input.length) throw new Error("BODYSTRUCTURE ended early");
    const c = input[i];
    if (c === "(") {
      i++;
      const items: Tok[] = [];
      for (;;) {
        skip();
        if (i >= input.length) throw new Error("BODYSTRUCTURE list ended early");
        if (input[i] === ")") {
          i++;
          return { t: "list", v: items };
        }
        items.push(parse());
      }
    }
    if (c === '"') {
      i++;
      let v = "";
      while (i < input.length && input[i] !== '"') {
        if (input[i] === "\\") i++;
        v += input[i++] ?? "";
      }
      if (input[i] === '"') i++;
      return { t: "str", v };
    }
    if (c === "\u0000") {
      const end = input.indexOf("\u0000", i + 1);
      const v = end === -1 ? input.slice(i + 1) : input.slice(i + 1, end);
      i = end === -1 ? input.length : end + 1;
      return { t: "str", v };
    }
    let atom = "";
    while (i < input.length && !" ()\"".includes(input[i])) atom += input[i++];
    if (/^NIL$/i.test(atom)) return { t: "nil" };
    if (/^\d+$/.test(atom)) return { t: "num", v: Number(atom) };
    return { t: "str", v: atom };
  };
  const tok = parse();
  return tok;
}

function asString(tok: Tok | undefined): string | undefined {
  if (!tok || tok.t === "nil") return undefined;
  if (tok.t === "str") return tok.v;
  if (tok.t === "num") return String(tok.v);
  return undefined;
}

function asNumber(tok: Tok | undefined): number {
  if (!tok) return 0;
  if (tok.t === "num") return tok.v;
  if (tok.t === "str" && /^\d+$/.test(tok.v)) return Number(tok.v);
  return 0;
}

function asParams(tok: Tok | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!tok || tok.t !== "list") return out;
  for (let i = 0; i + 1 < tok.v.length; i += 2) {
    const key = asString(tok.v[i]);
    const value = asString(tok.v[i + 1]);
    if (key && value !== undefined) out[key.toLowerCase()] = value;
  }
  return out;
}

function asDisposition(tok: Tok | undefined): { type?: string; params: Record<string, string> } {
  if (!tok || tok.t !== "list" || !tok.v.length) return { params: {} };
  return { type: asString(tok.v[0])?.toLowerCase(), params: asParams(tok.v[1]) };
}

function decodeRfc2231Value(value: string): string {
  const m = /^([^']*)'[^']*'(.*)$/.exec(value);
  const charset = (m?.[1] || "utf-8").toLowerCase();
  const raw = m ? m[2] : value;
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "%" && /^[0-9a-f]{2}$/i.test(raw.slice(i + 1, i + 3))) {
      bytes.push(parseInt(raw.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(raw.charCodeAt(i) & 0xff);
    }
  }
  try {
    return new TextDecoder(charset === "utf-8" || charset === "utf8" ? "utf-8" : charset, { fatal: false }).decode(
      Uint8Array.from(bytes),
    );
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(Uint8Array.from(bytes));
  }
}

function decodeRfc2047(value: string): string {
  return value.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, charset: string, enc: string, data: string) => {
    try {
      if (enc.toLowerCase() === "b") {
        const bin = atob(data.replace(/\s+/g, ""));
        const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
        return new TextDecoder(charset, { fatal: false }).decode(bytes);
      }
      const qp = data.replace(/_/g, " ");
      const bytes: number[] = [];
      for (let i = 0; i < qp.length; i++) {
        if (qp[i] === "=" && /^[0-9a-f]{2}$/i.test(qp.slice(i + 1, i + 3))) {
          bytes.push(parseInt(qp.slice(i + 1, i + 3), 16));
          i += 2;
        } else bytes.push(qp.charCodeAt(i) & 0xff);
      }
      return new TextDecoder(charset, { fatal: false }).decode(Uint8Array.from(bytes));
    } catch {
      return data;
    }
  });
}

/** Decode a filename from Content-Type / Content-Disposition parameters. */
export function filenameFromParams(...groups: Record<string, string>[]): string | undefined {
  const params: Record<string, string> = {};
  for (const g of groups) Object.assign(params, g);
  const continued = (base: string): string | undefined => {
    if (params[`${base}*`]) return decodeRfc2231Value(params[`${base}*`]);
    const pieces: string[] = [];
    for (let i = 0; ; i++) {
      const plain = params[`${base}*${i}`];
      const encoded = params[`${base}*${i}*`];
      if (plain === undefined && encoded === undefined) break;
      pieces.push(encoded !== undefined ? encoded : plain);
    }
    if (!pieces.length) return undefined;
    const joined = pieces.join("");
    return /'/.test(joined) || /%[0-9a-f]{2}/i.test(joined) ? decodeRfc2231Value(joined.includes("'") ? joined : `utf-8''${joined}`) : joined;
  };
  const name = continued("filename") || continued("name") || params.filename || params.name;
  if (!name) return undefined;
  return decodeRfc2047(name).trim() || undefined;
}

function parsePart(tok: Tok, part: string): BodyPart {
  if (tok.t !== "list" || !tok.v.length) throw new Error("BODYSTRUCTURE part isn't a list");
  if (tok.v[0]?.t === "list") {
    const children: BodyPart[] = [];
    let i = 0;
    while (i < tok.v.length && tok.v[i].t === "list") {
      children.push(parsePart(tok.v[i], part ? `${part}.${children.length + 1}` : String(children.length + 1)));
      i++;
    }
    const subtype = (asString(tok.v[i]) || "mixed").toLowerCase();
    const params = asParams(tok.v[i + 1]);
    const dsp = asDisposition(tok.v[i + 2]);
    return {
      part: part || "1",
      type: "multipart",
      subtype,
      mimeType: `multipart/${subtype}`,
      params,
      encoding: "7bit",
      size: 0,
      disposition: dsp.type,
      dispositionParams: dsp.params,
      filename: filenameFromParams(dsp.params, params),
      children,
    };
  }

  const type = (asString(tok.v[0]) || "application").toLowerCase();
  const subtype = (asString(tok.v[1]) || "octet-stream").toLowerCase();
  const params = asParams(tok.v[2]);
  let encodingIdx = 5;
  let sizeIdx = 6;
  if (type === "message" && subtype === "rfc822") {
    encodingIdx = 5;
    sizeIdx = 6;
  }
  const encoding = (asString(tok.v[encodingIdx]) || "7bit").toLowerCase();
  const size = asNumber(tok.v[sizeIdx]);
  // TEXT parts insert a line count after the octet count; MESSAGE/RFC822 inserts envelope, body and lines.
  let md5Idx = sizeIdx + 1;
  if (type === "text") md5Idx = sizeIdx + 2;
  if (type === "message" && subtype === "rfc822") md5Idx = sizeIdx + 3;
  const dsp = asDisposition(tok.v[md5Idx + 1]);
  return {
    part: part || "1",
    type,
    subtype,
    mimeType: `${type}/${subtype}`,
    params,
    encoding,
    size,
    disposition: dsp.type,
    dispositionParams: dsp.params,
    filename: filenameFromParams(dsp.params, params),
  };
}

export function parseBodyStructure(structure: string): BodyPart {
  return parsePart(tokenizeStructure(structure.trim()), "");
}

function isBodyText(part: BodyPart): boolean {
  if (part.disposition === "attachment") return false;
  if (part.filename && part.disposition !== "inline") return false;
  return part.type === "text" && (part.subtype === "plain" || part.subtype === "html");
}

function walkLeaves(part: BodyPart, out: BodyPart[]) {
  if (part.children?.length) {
    for (const child of part.children) walkLeaves(child, out);
    return;
  }
  out.push(part);
}

/** Attachment parts in the same order read_message uses: skip unnamed inline parts. */
export function attachmentParts(root: BodyPart): AttachmentPart[] {
  const leaves: BodyPart[] = [];
  walkLeaves(root, leaves);
  const picked = leaves.filter((p) => p.disposition === "attachment" || !!p.filename || !isBodyText(p));
  const visible = picked.filter((p) => p.disposition !== "inline" || !!p.filename);
  return visible.map((p, index) => ({
    index,
    part: p.part,
    name: p.filename || "(unnamed)",
    type: p.mimeType,
    encoding: p.encoding,
    size: p.size,
    inline: p.disposition === "inline",
  }));
}

export function decodeQuotedPrintable(input: Uint8Array): Uint8Array {
  const text = new TextDecoder("latin1").decode(input).replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "=" && /^[0-9a-f]{2}$/i.test(text.slice(i + 1, i + 3))) {
      out.push(parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      out.push(text.charCodeAt(i) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

export function decodeBase64Bytes(input: Uint8Array): Uint8Array {
  const cleaned = new TextDecoder("latin1").decode(input).replace(/[^A-Za-z0-9+/=]/g, "");
  if (!cleaned) return new Uint8Array();
  const bin = atob(cleaned + "===".slice((cleaned.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function decodeTransfer(bytes: Uint8Array, encoding: string): Uint8Array {
  const enc = encoding.toLowerCase();
  if (enc === "base64") return decodeBase64Bytes(bytes);
  if (enc === "quoted-printable") return decodeQuotedPrintable(bytes);
  return bytes;
}

export function decodeTextBytes(bytes: Uint8Array, charset?: string): string {
  const label = (charset || "utf-8").trim().toLowerCase() || "utf-8";
  try {
    return new TextDecoder(label, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

/** Split a raw RFC 822 message into headers and body. */
export function splitRaw(raw: string): { headers: string; body: string } {
  const idx = raw.search(/\r?\n\r?\n/);
  if (idx === -1) return { headers: raw, body: "" };
  const sep = raw.slice(idx).match(/^\r?\n\r?\n/)?.[0].length ?? 2;
  return { headers: raw.slice(0, idx), body: raw.slice(idx + sep) };
}

export function headerMap(headers: string): Record<string, string> {
  const unfolded = headers.replace(/\r?\n[ \t]+/g, " ");
  const out: Record<string, string> = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const m = /^([^:]+):\s*(.*)$/.exec(line);
    if (m) out[m[1].toLowerCase()] = m[2];
  }
  return out;
}

function parseHeaderParams(value: string): { value: string; params: Record<string, string> } {
  const [main, ...rest] = value.split(";");
  const params: Record<string, string> = {};
  for (const piece of rest) {
    const m = /^\s*([^=]+)=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))\s*$/.exec(piece);
    if (!m) continue;
    params[m[1].trim().toLowerCase()] = (m[2] ?? m[3] ?? "").replace(/\\(.)/g, "$1");
  }
  return { value: main.trim(), params };
}

export interface MimeNode {
  headers: Record<string, string>;
  headerText: string;
  body: string;
  children?: MimeNode[];
}

export function parseMime(raw: string): MimeNode {
  const { headers, body } = splitRaw(raw);
  const map = headerMap(headers);
  const ct = parseHeaderParams(map["content-type"] || "text/plain");
  const node: MimeNode = { headers: map, headerText: headers, body };
  if (ct.value.toLowerCase().startsWith("multipart/") && ct.params.boundary) {
    const boundary = ct.params.boundary;
    const parts: MimeNode[] = [];
    const chunks = body.split(new RegExp(`(?:^|\\r?\\n)--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?[ \\t]*(?:\\r?\\n|$)`));
    for (const chunk of chunks) {
      const trimmed = chunk.replace(/^\r?\n/, "");
      if (!trimmed.trim() || trimmed.trim() === "--") continue;
      parts.push(parseMime(trimmed));
    }
    node.children = parts;
  }
  return node;
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function paramsList(params: Record<string, string>): string {
  const keys = Object.keys(params);
  if (!keys.length) return "NIL";
  return `(${keys.map((k) => `${quote(k.toUpperCase())} ${quote(params[k])}`).join(" ")})`;
}

function dispositionList(map: Record<string, string>): string {
  const raw = map["content-disposition"];
  if (!raw) return "NIL";
  const parsed = parseHeaderParams(raw);
  return `(${quote(parsed.value.toUpperCase())} ${paramsList(parsed.params)})`;
}

function leafStructure(node: MimeNode): string {
  const ct = parseHeaderParams(node.headers["content-type"] || "text/plain; charset=utf-8");
  const [type, subtype] = ct.value.toLowerCase().split("/");
  const encoding = (node.headers["content-transfer-encoding"] || "7bit").toUpperCase();
  const size = new TextEncoder().encode(node.body).length;
  const lines = type === "text" ? ` ${node.body.split(/\r?\n/).length}` : "";
  const id = node.headers["content-id"] ? quote(node.headers["content-id"]) : "NIL";
  const desc = node.headers["content-description"] ? quote(node.headers["content-description"]) : "NIL";
  return `(${quote((type || "text").toUpperCase())} ${quote((subtype || "plain").toUpperCase())} ${paramsList(ct.params)} ${id} ${desc} ${quote(encoding)} ${size}${lines} NIL ${dispositionList(node.headers)} NIL)`;
}

/** BODYSTRUCTURE text for the fake IMAP server, matching real part numbers. */
export function mimeToBodyStructure(raw: string): string {
  const walk = (node: MimeNode): string => {
    if (node.children?.length) {
      const ct = parseHeaderParams(node.headers["content-type"] || "multipart/mixed");
      const subtype = (ct.value.split("/")[1] || "mixed").toUpperCase();
      return `(${node.children.map(walk).join("")} ${quote(subtype)} ${paramsList(ct.params)} ${dispositionList(node.headers)} NIL)`;
    }
    return leafStructure(node);
  };
  return walk(parseMime(raw));
}

function findSection(node: MimeNode, section: string): MimeNode | null {
  if (!section) return node;
  const nums = section.split(".").map(Number);
  let cur: MimeNode | null = node;
  if (!node.children?.length) return nums.length === 1 && nums[0] === 1 ? node : null;
  for (const n of nums) {
    if (!cur?.children || n < 1 || n > cur.children.length) return null;
    cur = cur.children[n - 1];
  }
  return cur;
}

/** Return one MIME section the way IMAP BODY[section] does. */
export function extractMimeSection(raw: string, section: string): string | null {
  const wantMime = /\.MIME$/i.test(section);
  const path = section.replace(/\.MIME$/i, "");
  const node = findSection(parseMime(raw), path);
  if (!node) return null;
  if (wantMime) return node.headerText + "\r\n";
  if (node.children?.length) {
    const ct = node.headers["content-type"] || "";
    return `${ct ? `Content-Type: ${ct}\r\n` : ""}\r\n${node.body}`;
  }
  return node.body;
}
