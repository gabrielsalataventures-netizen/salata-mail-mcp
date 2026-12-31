/**
 * Turn attachment bytes into text an assistant can read.
 * PDFs use unpdf (PDF.js). DOCX is a zip of XML. Other office binaries stay as base64.
 */

import { extractText, getDocumentProxy } from "unpdf";
import { decodeTextBytes, decodeTransfer } from "./mime";

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const MAX_EXTRACT_CHARS = 200_000;

export interface ExtractedContent {
  text?: string;
  pages?: number;
  text_truncated?: boolean;
  no_text_layer?: boolean;
  extract_note?: string;
}

function clip(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_EXTRACT_CHARS) return { text, truncated: false };
  return { text: text.slice(0, MAX_EXTRACT_CHARS), truncated: true };
}

function looksLikePdf(bytes: Uint8Array, mime: string, filename: string): boolean {
  if (/pdf/i.test(mime) || /\.pdf$/i.test(filename)) return true;
  return bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
}

function looksLikeDocx(mime: string, filename: string): boolean {
  return (
    /wordprocessingml|officedocument\.wordprocessingml/i.test(mime) ||
    /\.docx$/i.test(filename)
  );
}

function looksLikeText(mime: string, filename: string): boolean {
  return (
    /^text\//i.test(mime) ||
    /json|xml|javascript|csv/i.test(mime) ||
    /\.(txt|csv|json|xml|md|html?|ics)$/i.test(filename)
  );
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function unzipFile(bytes: Uint8Array, wanted: string): Promise<Uint8Array | null> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 0xffff; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const entries = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  for (let n = 0; n < entries; n++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) return null;
    const method = view.getUint16(offset + 10, true);
    const compressed = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOff = view.getUint32(offset + 42, true);
    const name = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    offset += 46 + nameLen + extraLen + commentLen;
    if (name !== wanted) continue;
    if (localOff + 30 > bytes.length || view.getUint32(localOff, true) !== 0x04034b50) return null;
    const localName = view.getUint16(localOff + 26, true);
    const localExtra = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + localName + localExtra;
    const slice = bytes.subarray(dataStart, dataStart + compressed);
    if (method === 0) return slice;
    if (method === 8) return inflateRaw(slice);
    return null;
  }
  return null;
}

function docxXmlToText(xml: string): string {
  return xml
    .replace(/<w:tab\b[^/]*\/>/g, "\t")
    .replace(/<w:br\b[^/]*\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<w:t\b[^>]*>/g, "")
    .replace(/<\/w:t>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function extractPdf(bytes: Uint8Array): Promise<ExtractedContent> {
  try {
    const pdf = await getDocumentProxy(bytes.slice());
    try {
      const { totalPages, text } = await extractText(pdf, { mergePages: false });
      const pages = Array.isArray(text) ? text : [String(text ?? "")];
      const marked = pages.map((page, i) => `--- Page ${i + 1} ---\n${String(page ?? "").trim()}`).join("\n\n");
      const useful = pages.some((page) => String(page ?? "").replace(/\s+/g, "").length > 0);
      if (!useful) {
        return {
          pages: totalPages,
          no_text_layer: true,
          extract_note:
            "This PDF has no text layer (it looks scanned or image-only). The file bytes are included as base64 so a client that can view PDFs or images can still use it.",
        };
      }
      const clipped = clip(marked);
      return {
        text: clipped.text,
        pages: totalPages,
        ...(clipped.truncated ? { text_truncated: true } : {}),
      };
    } finally {
      await pdf.loadingTask.destroy();
    }
  } catch (e) {
    return {
      extract_note: `Couldn't extract PDF text (${e instanceof Error ? e.message : "parse error"}). The file bytes are included as base64.`,
    };
  }
}

async function extractDocx(bytes: Uint8Array): Promise<ExtractedContent> {
  try {
    const xmlBytes = await unzipFile(bytes, "word/document.xml");
    if (!xmlBytes) {
      return { extract_note: "This DOCX file has no readable document.xml. The file bytes are included as base64." };
    }
    const text = docxXmlToText(new TextDecoder("utf-8", { fatal: false }).decode(xmlBytes));
    if (!text) return { extract_note: "This DOCX file has no readable text. The file bytes are included as base64." };
    const clipped = clip(text);
    return { text: clipped.text, ...(clipped.truncated ? { text_truncated: true } : {}) };
  } catch (e) {
    return {
      extract_note: `Couldn't extract DOCX text (${e instanceof Error ? e.message : "parse error"}). The file bytes are included as base64.`,
    };
  }
}

export async function extractAttachmentContent(
  bytes: Uint8Array,
  mime: string,
  filename: string,
  charset?: string,
): Promise<ExtractedContent> {
  if (looksLikePdf(bytes, mime, filename)) return extractPdf(bytes);
  if (looksLikeDocx(mime, filename)) return extractDocx(bytes);
  if (/html/i.test(mime) || /\.html?$/i.test(filename)) {
    const clipped = clip(htmlToText(decodeTextBytes(bytes, charset)));
    return { text: clipped.text, ...(clipped.truncated ? { text_truncated: true } : {}) };
  }
  if (looksLikeText(mime, filename)) {
    const clipped = clip(decodeTextBytes(bytes, charset));
    return { text: clipped.text, ...(clipped.truncated ? { text_truncated: true } : {}) };
  }
  return {};
}

export function decodePartBytes(encoded: Uint8Array, encoding: string): Uint8Array {
  return decodeTransfer(encoded, encoding);
}
