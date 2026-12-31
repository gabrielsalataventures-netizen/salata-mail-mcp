import net from "node:net";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MailConfig, readAttachment, readMessage } from "../src/mail";
import { attachmentParts, decodeTransfer, filenameFromParams, mimeToBodyStructure, parseBodyStructure } from "../src/mime";
import { FakeMailbox, msg, sampleMailbox, startFakeImap } from "./fake-imap";

const connectorFor = (port: number) => async () => {
  const sock = net.connect(port, "127.0.0.1");
  await new Promise((r) => sock.once("connect", r));
  const web = Duplex.toWeb(sock) as unknown as { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
  return { ...web, close: () => void sock.destroy() };
};

function pdfWithText(pages: string[]): Buffer {
  const objs: string[] = [];
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ");
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  const fontId = 3 + pages.length * 2;
  pages.forEach((line, i) => {
    const pageId = 3 + i * 2;
    const contentId = pageId + 1;
    const stream = `BT /F1 12 Tf 72 720 Td (${line.replace(/[()\\]/g, "\\$&")}) Tj ET`;
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`,
    );
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let body = "%PDF-1.4\n";
  const offsets = [0];
  objs.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  body += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

function pdfWithoutText(): Buffer {
  const stream = "q Q";
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  objs.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  body += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return ~c >>> 0;
}

function zipStore(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, "utf8");
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const localFull = Buffer.concat([local, nameBuf, data]);
    locals.push(localFull);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));
    offset += localFull.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(locals.length, 8);
  eocd.writeUInt16LE(locals.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
}

function b64(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString("base64");
}

let box: FakeMailbox;
let imap: Awaited<ReturnType<typeof startFakeImap>>;
let cfg: MailConfig;

beforeAll(async () => {
  box = sampleMailbox();
  const po = pdfWithText(["Purchase Order ST26-SAL-001", "Amount $4,000 due 2 Jan 2027"]);
  const scanned = pdfWithoutText();
  const docx = zipStore({
    "word/document.xml":
      '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Signed contract for Salata Ventures</w:t></w:r></w:p><w:p><w:r><w:t>Start date 2 January 2027</w:t></w:r></w:p></w:body></w:document>',
  });
  box.folders.INBOX.push(
    msg(
      1969,
      {
        From: "Gokhan Alptekin <gokhan.alptekin@sulfatrap.com>",
        To: "gabriel@salataventures.com",
        Subject: "PO and contract",
        Date: "Wed, 30 Dec 2026 14:20:31 -0700",
        "Message-ID": "<po1969@sulfatrap.com>",
        "MIME-Version": "1.0",
        "Content-Type": 'multipart/mixed; boundary="po"',
      },
      [
        "--po",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Please see the attached PO and contract.",
        "--po",
        'Content-Type: application/pdf; name="ST26-SAL-001.pdf"',
        'Content-Disposition: attachment; filename="ST26-SAL-001.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        b64(po),
        "--po",
        "Content-Type: application/pdf",
        "Content-Disposition: attachment; filename*=UTF-8''Salata_Ventures_SulfaTrap_Proposal%20Partially%20Executed.pdf",
        "Content-Transfer-Encoding: base64",
        "",
        b64(po),
        "--po--",
        "",
      ].join("\n"),
    ),
    msg(
      1970,
      {
        From: "Ops <ops@example.com>",
        To: "gabriel@salataventures.com",
        Subject: "QP CSV",
        "MIME-Version": "1.0",
        "Content-Type": 'multipart/mixed; boundary="q1"',
      },
      [
        "--q1",
        "Content-Type: text/plain",
        "",
        "see csv",
        "--q1",
        'Content-Type: text/csv; name="totals.csv"',
        'Content-Disposition: attachment; filename="totals.csv"',
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "item,amount=0D=0Awebsite,4000=0D=0A",
        "--q1--",
        "",
      ].join("\n"),
    ),
    msg(
      1971,
      {
        From: "Ops <ops@example.com>",
        To: "gabriel@salataventures.com",
        Subject: "DOCX and HTML",
        "MIME-Version": "1.0",
        "Content-Type": 'multipart/mixed; boundary="d1"',
      },
      [
        "--d1",
        "Content-Type: text/plain",
        "",
        "files",
        "--d1",
        'Content-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document; name="contract.docx"',
        'Content-Disposition: attachment; filename="contract.docx"',
        "Content-Transfer-Encoding: base64",
        "",
        b64(docx),
        "--d1",
        'Content-Type: text/html; name="note.html"',
        'Content-Disposition: attachment; filename="note.html"',
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "<p>Hello=20Gabriel</p>",
        "--d1--",
        "",
      ].join("\n"),
    ),
    msg(
      1972,
      {
        From: "Scan <scan@example.com>",
        To: "gabriel@salataventures.com",
        Subject: "Scanned PDF",
        "MIME-Version": "1.0",
        "Content-Type": 'multipart/mixed; boundary="s1"',
      },
      [
        "--s1",
        "Content-Type: text/plain",
        "",
        "scan",
        "--s1",
        'Content-Type: application/pdf; name="scan.pdf"',
        'Content-Disposition: attachment; filename="scan.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        b64(scanned),
        "--s1--",
        "",
      ].join("\n"),
    ),
    msg(
      1973,
      {
        From: "Inline <inline@example.com>",
        To: "gabriel@salataventures.com",
        Subject: "Inline image plus file",
        "MIME-Version": "1.0",
        "Content-Type": 'multipart/related; boundary="r1"',
      },
      [
        "--r1",
        "Content-Type: text/html",
        "",
        "<p>logo</p>",
        "--r1",
        'Content-Type: image/png; name="logo.png"',
        "Content-Disposition: inline; filename=\"logo.png\"",
        "Content-Transfer-Encoding: base64",
        "",
        "iVBORw0KGgo=",
        "--r1",
        'Content-Type: application/octet-stream; name="notes.bin"',
        'Content-Disposition: attachment; filename="notes.bin"',
        "Content-Transfer-Encoding: base64",
        "",
        "AQID",
        "--r1--",
        "",
      ].join("\n"),
    ),
  );
  imap = await startFakeImap(box);
  cfg = {
    connector: connectorFor(imap.port),
    username: box.user,
    password: box.pass,
    domain: "salataventures.com",
  };
});

afterAll(() => imap.close());

describe("MIME helpers", () => {
  it("decodes RFC 2231 filenames with spaces", () => {
    expect(
      filenameFromParams({
        "filename*": "UTF-8''Salata_Ventures_SulfaTrap_Proposal%20Partially%20Executed.pdf",
      }),
    ).toBe("Salata_Ventures_SulfaTrap_Proposal Partially Executed.pdf");
  });

  it("decodes quoted-printable and base64 transfer encodings", () => {
    const qp = decodeTransfer(new TextEncoder().encode("Caf=C3=A9=0D=0A"), "quoted-printable");
    expect(new TextDecoder().decode(qp)).toBe("Café\r\n");
    const b = decodeTransfer(new TextEncoder().encode("AQID"), "base64");
    expect([...b]).toEqual([1, 2, 3]);
  });
});

describe("read_attachment", () => {
  it("lists attachment ids on read_message and extracts PDF text with page markers", async () => {
    const listed = await readMessage(cfg, 1969);
    expect(listed.attachments.map((a) => a.name)).toEqual([
      "ST26-SAL-001.pdf",
      "Salata_Ventures_SulfaTrap_Proposal Partially Executed.pdf",
    ]);
    expect(listed.attachments[0].id).toBe("0");
    const before = imap.log.length;
    const po = await readAttachment(cfg, 1969, "INBOX", { filename: "ST26-SAL-001.pdf" });
    expect(po.text).toContain("--- Page 1 ---");
    expect(po.text).toContain("--- Page 2 ---");
    expect(po.text).toContain("Purchase Order ST26-SAL-001");
    expect(po.text).toContain("$4,000");
    expect(po.pages).toBe(2);
    const proposal = await readAttachment(cfg, 1969, "INBOX", {
      filename: "Salata_Ventures_SulfaTrap_Proposal Partially Executed.pdf",
    });
    expect(proposal.name).toBe("Salata_Ventures_SulfaTrap_Proposal Partially Executed.pdf");
    expect(proposal.text).toContain("Purchase Order ST26-SAL-001");
    const byId = await readAttachment(cfg, 1969, "INBOX", { attachment_id: "1" });
    expect(byId.index).toBe(1);
    expect(box.folders.INBOX.find((m) => m.uid === 1969)?.flags.includes("\\Seen")).toBe(false);
    const cmds = imap.log.slice(before);
    expect(cmds.some((l) => /BODY\.PEEK\[2\]/i.test(l))).toBe(true);
    expect(cmds.some((l) => /BODY\.PEEK\[\]/i.test(l))).toBe(false);
  });

  it("returns quoted-printable CSV text", async () => {
    const csv = await readAttachment(cfg, 1970, "INBOX", { index: 0 });
    expect(csv.text).toContain("website,4000");
  });

  it("extracts DOCX and HTML attachment text", async () => {
    const docx = await readAttachment(cfg, 1971, "INBOX", { filename: "contract.docx" });
    expect(docx.text).toContain("Signed contract for Salata Ventures");
    expect(docx.text).toContain("Start date 2 January 2027");
    const html = await readAttachment(cfg, 1971, "INBOX", { filename: "note.html" });
    expect(html.text).toContain("Hello Gabriel");
  });

  it("says clearly when a PDF has no text layer and still returns base64", async () => {
    const scan = await readAttachment(cfg, 1972, "INBOX", { filename: "scan.pdf" });
    expect(scan.no_text_layer).toBe(true);
    expect(scan.extract_note).toMatch(/no text layer/i);
    expect(scan.content_base64.length).toBeGreaterThan(10);
    expect(scan.text).toBeUndefined();
  });

  it("includes named inline parts and binary metadata", async () => {
    const listed = await readMessage(cfg, 1973);
    expect(listed.attachments.map((a) => a.name)).toEqual(["logo.png", "notes.bin"]);
    const bin = await readAttachment(cfg, 1973, "INBOX", { filename: "notes.bin" });
    expect(Buffer.from(bin.content_base64, "base64")).toEqual(Buffer.from([1, 2, 3]));
    expect(bin.text).toBeUndefined();
  });

  it("refuses personal mail attachments", async () => {
    await expect(readAttachment(cfg, 102, "INBOX", { index: 0 })).rejects.toThrow(/isn't to or from|No attachment/);
  });
});

describe("BODYSTRUCTURE attachment order", () => {
  it("numbers nested parts the way IMAP does", () => {
    const raw = [
      "Content-Type: multipart/mixed; boundary=\"outer\"",
      "",
      "--outer",
      "Content-Type: multipart/alternative; boundary=\"inner\"",
      "",
      "--inner",
      "Content-Type: text/plain",
      "",
      "Plain nested",
      "--inner",
      "Content-Type: text/html",
      "",
      "<p>HTML nested</p>",
      "--inner--",
      "--outer",
      'Content-Type: application/octet-stream; name="a.bin"',
      'Content-Disposition: attachment; filename="a.bin"',
      "Content-Transfer-Encoding: base64",
      "",
      "AQIDBA==",
      "--outer--",
      "",
    ].join("\r\n");
    const parts = attachmentParts(parseBodyStructure(mimeToBodyStructure(raw)));
    expect(parts.map((p) => ({ part: p.part, name: p.name }))).toEqual([{ part: "2", name: "a.bin" }]);
  });
});
