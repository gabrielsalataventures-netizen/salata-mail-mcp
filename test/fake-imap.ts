/**
 * A tiny in-memory IMAP server for tests. It understands just the commands the
 * read-only client sends, and records every command so tests can check that
 * nothing writes to the mailbox.
 */
import net from "node:net";
import { decodeMailboxName, encodeMailboxName } from "../src/imap";
import { extractMimeSection, mimeToBodyStructure } from "../src/mime";

export interface FakeMessage {
  uid: number;
  raw: string;
  flags: string[];
  date: string; // INTERNALDATE
}

export interface FakeMailbox {
  user: string;
  pass: string;
  folders: Record<string, FakeMessage[]>;
  folderFlags?: Record<string, string[]>;
}

const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");

function defaultFlags(name: string): string[] {
  const n = name.toLowerCase();
  if (n === "inbox") return ["\\Inbox"];
  if (n === "sent messages" || n === "sent" || n === "[gmail]/sent mail") return ["\\Sent"];
  if (n === "drafts" || n === "[gmail]/drafts") return ["\\Drafts"];
  if (n === "deleted messages" || n === "trash" || n === "[gmail]/trash") return ["\\Trash"];
  if (n === "junk" || n === "spam" || n === "[gmail]/spam") return ["\\Junk"];
  if (n === "archive" || n === "[gmail]/all mail") return ["\\Archive"];
  return [];
}

function bodyStructure(raw: string): string {
  try {
    return mimeToBodyStructure(raw);
  } catch {
    if (/content-disposition:\s*attachment/i.test(raw) || /filename=/i.test(raw)) {
      return `(("TEXT" "PLAIN" NIL NIL NIL "7BIT" 12 1)("APPLICATION" "PDF" ("NAME" "file.pdf") NIL NIL "BASE64" 20 NIL ("ATTACHMENT" ("FILENAME" "file.pdf")) NIL) "MIXED")`;
    }
    return `("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 12 1)`;
  }
}

export function msg(uid: number, headers: Record<string, string>, body: string, flags: string[] = []): FakeMessage {
  const head = Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
  return { uid, raw: crlf(`${head}\n\n${body}`), flags, date: "15-Dec-2026 10:00:00 -0700" };
}

type Tok = { t: "atom" | "str" | "list"; v: string; items?: Tok[] };

function tokenize(s: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const stack: Tok[][] = [out];
  while (i < s.length) {
    const c = s[i];
    if (c === " ") {
      i++;
    } else if (c === '"') {
      let v = "";
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\") i++;
        v += s[i++];
      }
      i++;
      stack[stack.length - 1].push({ t: "str", v });
    } else if (c === "(") {
      const list: Tok = { t: "list", v: "", items: [] };
      stack[stack.length - 1].push(list);
      stack.push(list.items!);
      i++;
    } else if (c === ")") {
      stack.pop();
      i++;
    } else if (c === "\u0000") {
      const end = s.indexOf("\u0000", i + 1);
      stack[stack.length - 1].push({ t: "str", v: s.slice(i + 1, end) });
      i = end + 1;
    } else {
      let v = "";
      while (i < s.length && !" ()".includes(s[i])) v += s[i++];
      // keep BODY.PEEK[...] style atoms whole including brackets with spaces
      if (v.includes("[") && !v.includes("]")) {
        while (i < s.length && s[i] !== "]") v += s[i++];
        while (i < s.length && s[i] !== " " && s[i] !== ")") v += s[i++];
      }
      stack[stack.length - 1].push({ t: "atom", v });
    }
  }
  return out;
}

function header(raw: string, name: string): string {
  const head = raw.split("\r\n\r\n")[0];
  const re = new RegExp(`^${name}:(.*)$`, "im");
  return re.exec(head)?.[1].trim() ?? "";
}

function matches(m: FakeMessage, toks: Tok[]): { ok: boolean; rest: Tok[] } {
  const [first, ...rest] = toks;
  const key = first.v.toUpperCase();
  const lower = (s: string) => s.toLowerCase();
  const take = (f: (arg: string) => boolean) => {
    const [arg, ...r] = rest;
    return { ok: f(arg.v), rest: r };
  };
  switch (key) {
    case "ALL":
      return { ok: true, rest };
    case "UNSEEN":
      return { ok: !m.flags.includes("\\Seen"), rest };
    case "SEEN":
      return { ok: m.flags.includes("\\Seen"), rest };
    case "FLAGGED":
      return { ok: m.flags.includes("\\Flagged"), rest };
    case "UNFLAGGED":
      return { ok: !m.flags.includes("\\Flagged"), rest };
    case "FROM":
    case "TO":
    case "CC":
    case "BCC":
    case "SUBJECT":
      return take((a) => lower(header(m.raw, key === "SUBJECT" ? "Subject" : key)).includes(lower(a)));
    case "TEXT":
      return take((a) => lower(m.raw).includes(lower(a)));
    case "HEADER": {
      const [field, value, ...r] = rest;
      return { ok: lower(header(m.raw, field.v)).includes(lower(value.v.replace(/^<|>$/g, ""))), rest: r };
    }
    case "SINCE":
    case "BEFORE":
      return take(() => true);
    case "OR": {
      const a = matches(m, rest);
      const b = matches(m, a.rest);
      return { ok: a.ok || b.ok, rest: b.rest };
    }
    default:
      throw new Error("unsupported search key " + key);
  }
}

export function startFakeImap(box: FakeMailbox, port = 0): Promise<{ port: number; log: string[]; close: () => void }> {
  const log: string[] = [];
  const server = net.createServer((sock) => {
    let selected: FakeMessage[] | null = null;
    let selectedName: string | null = null;
    let buf = Buffer.alloc(0);
    let pending = ""; // line being assembled across literals
    let literalNeed = 0;
    const send = (s: string) => sock.write(s);

    const handle = (line: string) => {
      const sp = line.indexOf(" ");
      const tag = line.slice(0, sp);
      const rest = line.slice(sp + 1);
      const toks = tokenize(rest);
      let cmd = toks[0].v.toUpperCase();
      let args = toks.slice(1);
      if (cmd === "UID") {
        cmd = "UID " + args[0].v.toUpperCase();
        args = args.slice(1);
      }
      log.push(cmd === "LOGIN" ? "LOGIN ***" : `${cmd} ${rest.slice(rest.indexOf(" ") + 1)}`);
      const okDone = (t = "done") => send(`${tag} OK ${t}\r\n`);
      switch (cmd) {
        case "CAPABILITY":
          send("* CAPABILITY IMAP4rev1 AUTH=PLAIN MOVE UIDPLUS SPECIAL-USE\r\n");
          return okDone();
        case "LOGIN":
          if (args[0].v === box.user && args[1].v === box.pass) return okDone("LOGIN completed");
          return send(`${tag} NO [AUTHENTICATIONFAILED] Authentication failed\r\n`);
        case "LIST":
          for (const f of Object.keys(box.folders)) {
            const extra = box.folderFlags?.[f] ?? defaultFlags(f);
            send(`* LIST (\\HasNoChildren${extra.length ? " " + extra.join(" ") : ""}) "/" "${encodeMailboxName(f)}"\r\n`);
          }
          return okDone();
        case "STATUS": {
          const f = box.folders[decodeMailboxName(args[0].v)];
          if (!f) return send(`${tag} NO no such folder\r\n`);
          const unseen = f.filter((m) => !m.flags.includes("\\Seen")).length;
          send(`* STATUS "${args[0].v}" (MESSAGES ${f.length} UNSEEN ${unseen})\r\n`);
          return okDone();
        }
        case "EXAMINE":
        case "SELECT": {
          const name = decodeMailboxName(args[0].v);
          const f = box.folders[name];
          if (!f) return send(`${tag} NO no such folder\r\n`);
          selected = f;
          selectedName = name;
          send(`* ${f.length} EXISTS\r\n`);
          return send(`${tag} OK [${cmd === "SELECT" ? "READ-WRITE" : "READ-ONLY"}] ${cmd} completed\r\n`);
        }
        case "UID SEARCH": {
          if (!selected) return send(`${tag} BAD no folder\r\n`);
          let crit = args;
          if (crit[0]?.v.toUpperCase() === "CHARSET") crit = crit.slice(2);
          const hits = selected.filter((m) => {
            let r = crit;
            let ok = true;
            while (r.length) {
              const res = matches(m, r);
              ok = ok && res.ok;
              r = res.rest;
            }
            return ok;
          });
          send(`* SEARCH${hits.map((h) => " " + h.uid).join("")}\r\n`);
          return okDone();
        }
        case "UID FETCH": {
          if (!selected) return send(`${tag} BAD no folder\r\n`);
          const set = args[0].v.split(",").map(Number);
          const items = rest.slice(rest.indexOf("("));
          selected.forEach((m, idx) => {
            if (!set.includes(m.uid)) return;
            if (/\bBODYSTRUCTURE\b/i.test(items) && !/BODY\.PEEK|BODY\[/i.test(items)) {
              send(`* ${idx + 1} FETCH (UID ${m.uid} BODYSTRUCTURE ${bodyStructure(m.raw)})\r\n`);
              return;
            }
            if (/\bFLAGS\b/i.test(items) && !/BODY\.PEEK|BODY\[|RFC822/i.test(items)) {
              send(`* ${idx + 1} FETCH (UID ${m.uid} FLAGS (${m.flags.join(" ")}))\r\n`);
              return;
            }
            let body = "";
            const hf = /HEADER\.FIELDS \(([^)]*)\)/i.exec(items);
            const section = /BODY(?:\.PEEK)?\[([^\]]*)\]/i.exec(items)?.[1] ?? "";
            if (hf) {
              const names = hf[1].split(/\s+/);
              const head = m.raw.split("\r\n\r\n")[0];
              body = head
                .split("\r\n")
                .filter((l) => names.some((n) => l.toUpperCase().startsWith(n + ":")))
                .join("\r\n") + "\r\n";
            } else if (section) {
              body = extractMimeSection(m.raw, section) ?? "";
              const part = /<0\.(\d+)>/.exec(items);
              if (part) body = body.slice(0, Number(part[1]));
            } else {
              const part = /<0\.(\d+)>/.exec(items);
              body = part ? m.raw.slice(0, Number(part[1])) : m.raw;
            }
            const size = Buffer.byteLength(body);
            const label = hf ? `BODY[HEADER.FIELDS (${hf[1]})]` : section ? `BODY[${section}]<0>` : "BODY[]<0>";
            sock.write(
              `* ${idx + 1} FETCH (UID ${m.uid} FLAGS (${m.flags.join(" ")}) INTERNALDATE "${m.date}" RFC822.SIZE ${Buffer.byteLength(m.raw)} ${label} {${size}}\r\n`,
            );
            sock.write(body);
            sock.write(")\r\n");
          });
          return okDone();
        }
        case "UID STORE": {
          if (!selected) return send(`${tag} BAD no folder\r\n`);
          const set = args[0].v.split(",").map(Number);
          const op = args[1].v.toUpperCase();
          const flags = args[2]?.t === "list" ? (args[2].items ?? []).map((t) => t.v) : [];
          selected.forEach((m, idx) => {
            if (!set.includes(m.uid)) return;
            if (op === "+FLAGS" || op === "+X-GM-LABELS") {
              for (const f of flags) if (!m.flags.includes(f)) m.flags.push(f);
            } else if (op === "-FLAGS" || op === "-X-GM-LABELS") {
              m.flags = m.flags.filter((f) => !flags.includes(f));
            } else {
              m.flags = [...flags];
            }
            send(`* ${idx + 1} FETCH (UID ${m.uid} FLAGS (${m.flags.join(" ")}))\r\n`);
          });
          return okDone();
        }
        case "UID COPY":
        case "UID MOVE": {
          if (!selected || !selectedName) return send(`${tag} BAD no folder\r\n`);
          const set = args[0].v.split(",").map(Number);
          const dest = box.folders[decodeMailboxName(args[1].v)];
          if (!dest) return send(`${tag} NO [TRYCREATE] no such folder\r\n`);
          const moving = selected.filter((m) => set.includes(m.uid));
          for (const m of moving) {
            const uid = Math.max(0, ...Object.values(box.folders).flat().map((x) => x.uid)) + 1;
            dest.push({ ...m, uid, flags: [...m.flags] });
          }
          if (cmd === "UID MOVE") {
            box.folders[selectedName] = selected.filter((m) => !set.includes(m.uid));
            selected = box.folders[selectedName];
          }
          return okDone();
        }
        case "UID EXPUNGE":
        case "EXPUNGE": {
          if (!selected || !selectedName) return send(`${tag} BAD no folder\r\n`);
          const set = cmd === "UID EXPUNGE" ? args[0].v.split(",").map(Number) : null;
          const keep: FakeMessage[] = [];
          selected.forEach((m, idx) => {
            const doomed = m.flags.includes("\\Deleted") && (!set || set.includes(m.uid));
            if (doomed) send(`* ${idx + 1} EXPUNGE\r\n`);
            else keep.push(m);
          });
          box.folders[selectedName] = keep;
          selected = keep;
          return okDone();
        }
        case "CREATE": {
          const created = decodeMailboxName(args[0].v);
          if (box.folders[created]) return send(`${tag} NO folder exists\r\n`);
          box.folders[created] = [];
          return okDone();
        }
        case "DELETE": {
          const del = decodeMailboxName(args[0].v);
          if (!box.folders[del]) return send(`${tag} NO no such folder\r\n`);
          delete box.folders[del];
          return okDone();
        }
        case "RENAME": {
          const from = decodeMailboxName(args[0].v);
          const to = decodeMailboxName(args[1].v);
          if (!box.folders[from]) return send(`${tag} NO no such folder\r\n`);
          box.folders[to] = box.folders[from];
          delete box.folders[from];
          return okDone();
        }
        case "APPEND": {
          const folder = box.folders[decodeMailboxName(args[0].v)];
          if (!folder) return send(`${tag} NO [TRYCREATE] no such folder\r\n`);
          const flags = args[1]?.t === "list" ? (args[1].items ?? []).map((t) => t.v) : [];
          const raw = args[args.length - 1].v;
          const uid = Math.max(0, ...Object.values(box.folders).flat().map((m) => m.uid)) + 1;
          folder.push({ uid, raw, flags, date: "20-Dec-2026 10:00:00 -0700" });
          return okDone(`[APPENDUID 1 ${uid}] APPEND completed`);
        }
        case "LOGOUT":
          send("* BYE logging out\r\n");
          okDone();
          return sock.end();
        default:
          return send(`${tag} BAD command not supported by fake server\r\n`);
      }
    };

    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (literalNeed > 0) {
          if (buf.length < literalNeed) return;
          pending += "\u0000" + buf.subarray(0, literalNeed).toString("utf8") + "\u0000";
          buf = buf.subarray(literalNeed);
          literalNeed = 0;
          continue;
        }
        const i = buf.indexOf("\r\n");
        if (i === -1) return;
        const line = buf.subarray(0, i).toString("utf8");
        buf = buf.subarray(i + 2);
        const lit = /\{(\d+)\}$/.exec(line);
        if (lit) {
          pending += line.slice(0, lit.index);
          literalNeed = Number(lit[1]);
          send("+ go ahead\r\n");
          continue;
        }
        const full = pending + line;
        pending = "";
        handle(full);
      }
    });
    sock.on("error", () => {});
    send("* OK fake IMAP ready\r\n");
  });
  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({ port: addr.port, log, close: () => server.close() });
    }),
  );
}

/** A small fictional mailbox used by the tests and the local end-to-end run. */
export function sampleMailbox(): FakeMailbox {
  return {
    user: "tester",
    pass: "app-pass-1234",
    folders: {
      INBOX: [
        msg(
          101,
          {
            From: "Test Client <client@example.com>",
            To: "gabriel@salataventures.com",
            Subject: "=?UTF-8?B?Q290aXphY2nDs24gcGFyYSBlbCBwYW4=?=",
            Date: "Mon, 14 Dec 2026 09:00:00 -0700",
            "Message-ID": "<a1@example.com>",
            "MIME-Version": "1.0",
            "Content-Type": 'multipart/mixed; boundary="b1"',
          },
          [
            "--b1",
            "Content-Type: text/plain; charset=utf-8",
            "Content-Transfer-Encoding: 8bit",
            "",
            "Hola Gabriel, ¿me mandas la cotización del sistema?",
            "--b1",
            'Content-Type: application/pdf; name="menu.pdf"',
            'Content-Disposition: attachment; filename="menu.pdf"',
            "Content-Transfer-Encoding: base64",
            "",
            "JVBERi0xLjQKJeLjz9MK",
            "--b1--",
            "",
          ].join("\n"),
        ),
        msg(
          102,
          {
            From: "Bank Alerts <alerts@example.org>",
            To: "personal.person@icloud.com",
            Subject: "Personal: your statement",
            Date: "Mon, 14 Dec 2026 10:00:00 -0700",
          },
          "This is personal mail and must never be returned.",
        ),
        msg(
          103,
          {
            From: "Partner Co <hello@example.net>",
            To: "someone@example.net",
            Cc: "anna@salataventures.com",
            Subject: "Meeting notes",
            Date: "Tue, 15 Dec 2026 08:30:00 -0700",
            "Content-Type": "text/html; charset=utf-8",
          },
          "<html><body><p>Notes from <b>today</b></p><ul><li>Proposal due Friday</li></ul><script>alert(1)</script></body></html>",
          ["\\Seen"],
        ),
      ],
      Drafts: [],
      "Deleted Messages": [],
      Junk: [],
      Archive: [],
      "Sent Messages": [
        msg(
          201,
          {
            From: "Gabriel <gabriel@salataventures.com>",
            To: "client@example.com",
            Subject: "Re: Cotización",
            Date: "Mon, 14 Dec 2026 11:00:00 -0700",
            "Content-Type": "text/plain; charset=utf-8",
          },
          "Te la mando hoy.",
          ["\\Seen"],
        ),
      ],
    },
  };
}
