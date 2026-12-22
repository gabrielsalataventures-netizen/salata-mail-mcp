/**
 * A tiny in-memory IMAP server for tests. It understands just the commands the
 * read-only client sends, and records every command so tests can check that
 * nothing writes to the mailbox.
 */
import net from "node:net";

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
  /** Per-folder UIDVALIDITY. Default 1. */
  uidvalidity?: Record<string, number>;
}

export interface FakeImapStats {
  connections: number;
  commands: number;
  logins: number;
  searches: number;
  /** Messages the server walked during UID SEARCH (full-mailbox scans). */
  searchScanned: number;
  fetches: number;
  /** Messages returned by FETCH / UID FETCH. */
  fetchReturned: number;
  examines: number;
  /** Modelled IMAP cost in milliseconds (no real sleeping). */
  simulatedMs: number;
}

const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");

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

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseImapDay(value: string): number | null {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(value.trim());
  if (!m) return null;
  const month = MONTHS[m[2].toLowerCase()];
  if (month === undefined) return null;
  return Date.UTC(Number(m[3]), month, Number(m[1]));
}

function messageDay(m: FakeMessage): number {
  const internal = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(m.date);
  if (internal) {
    const month = MONTHS[internal[2].toLowerCase()];
    if (month !== undefined) return Date.UTC(Number(internal[3]), month, Number(internal[1]));
  }
  const parsed = Date.parse(header(m.raw, "Date"));
  return Number.isNaN(parsed) ? 0 : parsed;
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
    case "FROM":
    case "TO":
    case "CC":
    case "SUBJECT":
      return take((a) => lower(header(m.raw, key === "SUBJECT" ? "Subject" : key)).includes(lower(a)));
    case "TEXT":
      return take((a) => lower(m.raw).includes(lower(a)));
    case "SINCE":
      return take((a) => {
        const day = parseImapDay(a);
        return day === null ? true : messageDay(m) >= day;
      });
    case "BEFORE":
      return take((a) => {
        const day = parseImapDay(a);
        return day === null ? true : messageDay(m) < day;
      });
    case "OR": {
      const a = matches(m, rest);
      const b = matches(m, a.rest);
      return { ok: a.ok || b.ok, rest: b.rest };
    }
    default:
      throw new Error("unsupported search key " + key);
  }
}

/** Expand an IMAP sequence/UID set such as `1,2,5:8` or `40:*`. */
export function expandMessageSet(spec: string, ids: number[]): number[] {
  if (!ids.length) return [];
  const maxId = ids[ids.length - 1];
  const wanted = new Set<number>();
  for (const part of spec.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token === "*") {
      wanted.add(maxId);
      continue;
    }
    const range = /^(\d+|\*):(\d+|\*)$/.exec(token);
    if (range) {
      const a = range[1] === "*" ? maxId : Number(range[1]);
      const b = range[2] === "*" ? maxId : Number(range[2]);
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (const id of ids) if (id >= lo && id <= hi) wanted.add(id);
    } else {
      const n = Number(token);
      if (Number.isFinite(n)) wanted.add(n);
    }
  }
  return ids.filter((id) => wanted.has(id));
}

function nextUid(folder: FakeMessage[]): number {
  return Math.max(0, ...folder.map((m) => m.uid)) + 1;
}

const COST = {
  connect: 45,
  capability: 6,
  login: 28,
  list: 8,
  examine: 10,
  // iCloud UID SEARCH OR OR across a large mailbox is the v3 bottleneck.
  searchPerMessage: 2.2,
  fetchPerMessage: 0.35,
  logout: 4,
};

export function startFakeImap(
  box: FakeMailbox,
  port = 0,
): Promise<{ port: number; log: string[]; stats: FakeImapStats; resetStats: () => void; close: () => void }> {
  const log: string[] = [];
  const stats: FakeImapStats = {
    connections: 0,
    commands: 0,
    logins: 0,
    searches: 0,
    searchScanned: 0,
    fetches: 0,
    fetchReturned: 0,
    examines: 0,
    simulatedMs: 0,
  };
  const resetStats = () => {
    stats.connections = 0;
    stats.commands = 0;
    stats.logins = 0;
    stats.searches = 0;
    stats.searchScanned = 0;
    stats.fetches = 0;
    stats.fetchReturned = 0;
    stats.examines = 0;
    stats.simulatedMs = 0;
    log.length = 0;
  };
  const server = net.createServer((sock) => {
    stats.connections++;
    stats.simulatedMs += COST.connect;
    let selected: FakeMessage[] | null = null;
    let selectedName = "";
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
      stats.commands++;
      const okDone = (t = "done") => send(`${tag} OK ${t}\r\n`);
      switch (cmd) {
        case "CAPABILITY":
          stats.simulatedMs += COST.capability;
          send("* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n");
          return okDone();
        case "LOGIN":
          stats.logins++;
          stats.simulatedMs += COST.login;
          if (args[0].v === box.user && args[1].v === box.pass) return okDone("LOGIN completed");
          return send(`${tag} NO [AUTHENTICATIONFAILED] Authentication failed\r\n`);
        case "LIST":
          stats.simulatedMs += COST.list;
          for (const f of Object.keys(box.folders)) send(`* LIST (\\HasNoChildren) "/" "${f}"\r\n`);
          return okDone();
        case "EXAMINE": {
          stats.examines++;
          stats.simulatedMs += COST.examine;
          const f = box.folders[args[0].v];
          if (!f) return send(`${tag} NO no such folder\r\n`);
          selected = f;
          selectedName = args[0].v;
          const uidvalidity = box.uidvalidity?.[selectedName] ?? 1;
          send(`* ${f.length} EXISTS\r\n`);
          send(`* 0 RECENT\r\n`);
          send(`* OK [UIDVALIDITY ${uidvalidity}] UIDs valid\r\n`);
          send(`* OK [UIDNEXT ${nextUid(f)}] Predicted next UID\r\n`);
          return send(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
        }
        case "UID SEARCH": {
          if (!selected) return send(`${tag} BAD no folder\r\n`);
          stats.searches++;
          stats.searchScanned += selected.length;
          stats.simulatedMs += COST.searchPerMessage * selected.length;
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
        case "FETCH":
        case "UID FETCH": {
          if (!selected) return send(`${tag} BAD no folder\r\n`);
          const uidMode = cmd === "UID FETCH";
          const ids = uidMode ? selected.map((m) => m.uid) : selected.map((_, i) => i + 1);
          const wanted = new Set(expandMessageSet(args[0].v, ids));
          const items = rest.slice(rest.indexOf("("));
          let returned = 0;
          selected.forEach((m, idx) => {
            const id = uidMode ? m.uid : idx + 1;
            if (!wanted.has(id)) return;
            returned++;
            let body = "";
            const hf = /HEADER\.FIELDS \(([^)]*)\)/i.exec(items);
            const flagsOnly = !hf && !/BODY\.PEEK/i.test(items) && /FLAGS/i.test(items);
            if (hf) {
              const names = hf[1].split(/\s+/);
              const head = m.raw.split("\r\n\r\n")[0];
              body = head
                .split("\r\n")
                .filter((l) => names.some((n) => l.toUpperCase().startsWith(n + ":")))
                .join("\r\n") + "\r\n";
            } else if (!flagsOnly) {
              const part = /<0\.(\d+)>/.exec(items);
              body = part ? m.raw.slice(0, Number(part[1])) : m.raw;
            }
            const size = Buffer.byteLength(body);
            const label = hf ? `BODY[HEADER.FIELDS (${hf[1]})]` : flagsOnly ? "" : "BODY[]<0>";
            if (flagsOnly) {
              sock.write(
                `* ${idx + 1} FETCH (UID ${m.uid} FLAGS (${m.flags.join(" ")}) INTERNALDATE "${m.date}" RFC822.SIZE ${Buffer.byteLength(m.raw)})\r\n`,
              );
            } else {
              sock.write(
                `* ${idx + 1} FETCH (UID ${m.uid} FLAGS (${m.flags.join(" ")}) INTERNALDATE "${m.date}" RFC822.SIZE ${Buffer.byteLength(m.raw)} ${label} {${size}}\r\n`,
              );
              sock.write(body);
              sock.write(")\r\n");
            }
          });
          stats.fetches++;
          stats.fetchReturned += returned;
          stats.simulatedMs += COST.fetchPerMessage * Math.max(returned, 1);
          return okDone();
        }
        case "APPEND": {
          const folder = box.folders[args[0].v];
          if (!folder) return send(`${tag} NO [TRYCREATE] no such folder\r\n`);
          const flags = args[1]?.t === "list" ? (args[1].items ?? []).map((t) => t.v) : [];
          const raw = args[args.length - 1].v;
          const uid = Math.max(0, ...Object.values(box.folders).flat().map((m) => m.uid)) + 1;
          folder.push({ uid, raw, flags, date: "20-Dec-2026 10:00:00 -0700" });
          return okDone(`[APPENDUID 1 ${uid}] APPEND completed`);
        }
        case "LOGOUT":
          stats.simulatedMs += COST.logout;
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
    send("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] fake IMAP ready\r\n");
  });
  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({ port: addr.port, log, stats, resetStats, close: () => server.close() });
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

/** A 2,000-message mailbox used by the v4 speed benchmark. */
export function largeMailbox(count = 2000): FakeMailbox {
  const inbox: FakeMessage[] = [];
  const junk: FakeMessage[] = [];
  for (let i = 1; i <= count; i++) {
    const business = i % 3 !== 0;
    const seen = i % 4 === 0;
    inbox.push(
      msg(
        i,
        {
          From: business ? `Client ${i} <client${i}@example.com>` : `Personal ${i} <friend${i}@icloud.com>`,
          To: business ? "gabriel@salataventures.com" : "personal.person@icloud.com",
          Subject: business ? `Business note ${i}` : `Personal note ${i}`,
          Date: "Mon, 14 Dec 2026 09:00:00 -0700",
          "Message-ID": `<m${i}@example.com>`,
        },
        business ? `Business body ${i}` : `Personal body ${i} must stay hidden.`,
        seen ? ["\\Seen"] : [],
      ),
    );
  }
  for (let i = 1; i <= 40; i++) {
    junk.push(
      msg(
        10000 + i,
        {
          From: `Spam ${i} <spam${i}@example.net>`,
          To: "gabriel@salataventures.com",
          Subject: `Junk note ${i}`,
          Date: "Tue, 15 Dec 2026 08:00:00 -0700",
        },
        `Junk body ${i}`,
      ),
    );
  }
  return {
    user: "tester",
    pass: "app-pass-1234",
    folders: { INBOX: inbox, Junk: junk, "Sent Messages": [] },
    uidvalidity: { INBOX: 42, Junk: 7, "Sent Messages": 3 },
  };
}
