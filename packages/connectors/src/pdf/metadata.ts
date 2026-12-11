import { PDFArray, PDFDict, PDFDocument, PDFName } from "pdf-lib";

/**
 * File-level signs that a bank statement PDF is not the file the bank produced. Banks export
 * statements from their own systems, in one go: a statement last saved by a PDF editor, saved a
 * second time, passed through a converter, printed from a browser, or with text boxes placed on
 * its pages deserves a closer look. These are hints for a person, never a decline.
 *
 * The checks were calibrated on real statements from a dozen banks: none of the bank-produced
 * files trips any of them (a linearized file's two cross-reference sections are not a second
 * save; a bank's own imaging system produces picture-only pages with a producer of its own).
 *
 * Checked again on 538 files from about a hundred deals: a statement that names no program yet
 * carries Adobe's save stamp turned up in two deals only, and other merchants' statements from
 * the same bank system carry neither a program name nor a stamp.
 */

export type PdfFlagCode =
  | "EDITOR_SOFTWARE"
  | "CONVERTED"
  | "PRINTED_COPY"
  | "SAVED_AGAIN"
  | "RESAVED_UNNAMED"
  | "TYPED_OVER"
  | "NO_FILE_HISTORY"
  | "MODIFIED_AFTER_CREATION"
  | "UNREADABLE";

export interface PdfInspection {
  pageCount: number | null;
  producer: string | null;
  creator: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
  encrypted: boolean;
  /** Times the file was saved: 1 for a file produced in one go. */
  revisions: number;
  /** Every page is a picture, with no text of its own (a scan, a photo, an imaged statement). */
  imageOnly: boolean;
  flags: { code: PdfFlagCode; message: string }[];
}

/** Programs made to change a PDF or to build a document by hand. */
const EDITORS =
  /(photoshop|illustrator|acrobat\s*(pro|dc|standard)|foxit\s*(phantom|editor|pdf editor)|nitro|pdfelement|wondershare|sejda|smallpdf|ilovepdf|pdf-?xchange|pdfescape|canva|inkscape|gimp|pdf\s*editor|microsoft.*(word|excel|powerpoint|publisher)|libreoffice|openoffice|google docs|pdffiller|dochub|soda\s*pdf|xodo|pdf\s*expert|kofax|power\s*pdf|bluebeam|master\s*pdf|pdf24|pdf\s*candy|pdfcandy|pdfsam|hipdf|lightpdf|pdf2go|pdfzorro|apowerpdf|finereader|coreldraw|affinity|pixelmator|snagit|pdf\s*studio|pdf\s*architect|able2extract|docfly|formswift)/i;
/** Services that rebuild a PDF from another file: what comes out is not the bank's file. */
const CONVERTERS = /(convertapi|cloudconvert|zamzar|online-?convert|convertio|freepdfconvert)/i;
/** A page printed to PDF from a browser or from the computer's print dialog. */
const PRINTERS =
  /(skia\/pdf|chromium|headlesschrome|pdfium|microsoft:? print to pdf|quartz pdfcontext|mozilla\/5\.0|cutepdf|pdfcreator|dopdf|bullzip|primopdf|novapdf)/i;
/** Phone and web tools that wrap pictures into a PDF. */
const SCAN_APPS =
  /(camscanner|adobe scan|genius scan|microsoft (office )?lens|tiny ?scanner|scanner pro|turboscan|img2pdf|jspdf|imagemagick|pillow)/i;
/** Things placed on top of a page after it was made. Links and highlights are harmless. */
const OVERLAYS = new Set([
  "FreeText",
  "Stamp",
  "Redact",
  "Square",
  "Circle",
  "Ink",
  "Line",
  "Polygon",
  "Widget",
]);

/** Text an encrypted or damaged Info entry gives back is noise, not a program name. */
function readable(value: string | null): string | null {
  if (!value) return null;
  const v = value.trim();
  if (!v) return null;
  // A program name is plain text; a trademark sign or two aside, anything else is noise.
  const odd = [...v].filter((c) => c < " " || c > "~").length;
  return odd / v.length > 0.15 ? null : v;
}

/** The stamp Adobe's software leaves in a file it saves, with the day of that save if it is there. */
function adobeStamp(raw: string): { savedAt: string | null } | null {
  if (!/x:xmptk="Adobe XMP Core/.test(raw)) return null;
  const day = raw.match(/<xmp:(?:ModifyDate|MetadataDate|CreateDate)>(\d{4}-\d\d-\d\d)/);
  return { savedAt: day?.[1] ?? null };
}

/** Program names written in the file's XMP packet (kept even when the Info entries are cleaned). */
function xmpPrograms(raw: string): string[] {
  const packets = raw.match(/<x:xmpmeta[\s\S]{0,60000}?<\/x:xmpmeta>/g) ?? [];
  const out: string[] = [];
  for (const x of packets) {
    for (const tag of ["xmp:CreatorTool", "pdf:Producer", "stEvt:softwareAgent"]) {
      const re = new RegExp(`<${tag}>([^<]{1,200})<|${tag}="([^"]{1,200})"`, "g");
      for (const m of x.matchAll(re)) out.push((m[1] ?? m[2])!.trim());
    }
  }
  return [...new Set(out.filter(Boolean))];
}

export async function inspectPdf(data: Buffer): Promise<PdfInspection> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(data, { updateMetadata: false, ignoreEncryption: true });
  } catch {
    return {
      pageCount: null,
      producer: null,
      creator: null,
      createdAt: null,
      modifiedAt: null,
      encrypted: false,
      revisions: 1,
      imageOnly: false,
      flags: [{ code: "UNREADABLE", message: "The PDF could not be opened to check its history." }],
    };
  }
  // Some bank exports have no Info dictionary at all, or odd values in it (pdf-lib then
  // throws "Expected instance of PDFDict, but got undefined"), and some write dates like
  // "9/1/2026 04:10:24", which pdf-lib refuses: every read is "unknown" rather than a crash.
  const safe = <T>(get: () => T | undefined): T | null => {
    try {
      return get() ?? null;
    } catch {
      return null;
    }
  };
  const encrypted = safe(() => doc.isEncrypted) ?? false;
  // In an encrypted file the Info entries are encrypted too: what comes back is noise.
  const producer = encrypted ? null : readable(safe(() => doc.getProducer()));
  const creator = encrypted ? null : readable(safe(() => doc.getCreator()));
  const date = (get: () => Date | undefined) => {
    const d = encrypted ? null : safe(get);
    return d && !Number.isNaN(d.getTime()) ? d : null;
  };
  const created = date(() => doc.getCreationDate());
  const modified = date(() => doc.getModificationDate());
  const flags: PdfInspection["flags"] = [];

  const raw = data.toString("latin1");
  const programs = [producer, creator, ...xmpPrograms(raw)].filter((v): v is string => !!v);
  const named = (re: RegExp) => programs.find((v) => re.test(v)) ?? null;

  const editor = named(EDITORS);
  if (editor) {
    flags.push({
      code: "EDITOR_SOFTWARE",
      message: `Last saved with "${editor}", not the bank's own system.`,
    });
  }
  const converter = named(CONVERTERS);
  const day = (d: Date) => d.toISOString().slice(0, 10);
  if (converter) {
    const when =
      created && modified && day(created) !== day(modified)
        ? ` on ${day(modified)} (first made ${day(created)})`
        : "";
    flags.push({
      code: "CONVERTED",
      message: `Rebuilt by the converter "${converter}"${when}: this is not the file as the bank produced it.`,
    });
  }
  const printer = editor || converter ? null : named(PRINTERS);
  if (printer) {
    flags.push({
      code: "PRINTED_COPY",
      message: `Printed to PDF from a browser or a computer ("${printer.slice(0, 60)}"), not downloaded as the bank's statement file.`,
    });
  }

  // Each save adds a cross-reference section; a linearized ("fast web view") file has two
  // from the start, so that pair counts as one.
  const sections = (raw.match(/startxref/g) ?? []).length;
  const linearized = /\/Linearized/.test(raw.slice(0, 2048));
  const revisions = Math.max(1, sections - (linearized ? 1 : 0));
  if (revisions > 1) {
    flags.push({
      code: "SAVED_AGAIN",
      message: `Saved ${revisions} times: something was added or changed after the file was first produced.`,
    });
  }

  // What sits on top of the pages, and whether the pages have any text of their own.
  const pages = safe(() => doc.getPages()) ?? [];
  const overlays = new Map<string, number>();
  let textPages = 0;
  for (const p of pages) {
    const fonts = safe(() => p.node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict));
    if (fonts && fonts.entries().length > 0) textPages++;
    const annots = safe(() => p.node.Annots());
    if (!(annots instanceof PDFArray)) continue;
    for (let i = 0; i < annots.size(); i++) {
      const a = safe(() => annots.lookupMaybe(i, PDFDict));
      const kind = String(a?.get(PDFName.of("Subtype")) ?? "").replace(/^\//, "");
      if (OVERLAYS.has(kind)) overlays.set(kind, (overlays.get(kind) ?? 0) + 1);
    }
  }
  if (overlays.size) {
    const what = [...overlays.entries()].map(([k, n]) => `${LABEL[k] ?? k} ×${n}`).join(", ");
    flags.push({
      code: "TYPED_OVER",
      message: `Has items placed on top of the pages after they were made (${what}).`,
    });
  }
  const imageOnly = pages.length > 0 && textPages === 0;

  // A bank's system either names itself or leaves no trace at all. A file that names no program
  // but carries the stamp Adobe's software writes when it saves was opened and saved by a person.
  const stamp = adobeStamp(raw);
  if (!encrypted && programs.length === 0 && !imageOnly && stamp) {
    const on = stamp.savedAt ?? created?.toISOString().slice(0, 10) ?? null;
    flags.push({
      code: "RESAVED_UNNAMED",
      message: `Saved with Adobe software${on ? ` on ${on}` : ""} and names no program that made it: a copy someone opened and saved again, not the file as the bank issued it. Ask for the PDF downloaded from the bank.`,
    });
  }
  if (imageOnly && !encrypted && ((!producer && !creator) || named(SCAN_APPS))) {
    flags.push({
      code: "NO_FILE_HISTORY",
      message:
        "A scan or picture with no bank file behind it: edits cannot be ruled out from the file. Ask for the PDF downloaded from the bank.",
    });
  }

  // A converter's later date is already said in its own flag.
  if (
    !converter &&
    created &&
    modified &&
    modified.getTime() - created.getTime() > 24 * 3_600_000
  ) {
    const days = Math.round((modified.getTime() - created.getTime()) / 86_400_000);
    flags.push({
      code: "MODIFIED_AFTER_CREATION",
      message: `Modified ${days} day(s) after it was created (${created.toISOString().slice(0, 10)} → ${modified.toISOString().slice(0, 10)}).`,
    });
  }
  return {
    pageCount: safe(() => doc.getPageCount()),
    producer,
    creator,
    createdAt: created?.toISOString() ?? null,
    modifiedAt: modified?.toISOString() ?? null,
    encrypted,
    revisions,
    imageOnly,
    flags,
  };
}

const LABEL: Record<string, string> = {
  FreeText: "text box",
  Stamp: "stamp",
  Redact: "redaction",
  Square: "box",
  Circle: "circle",
  Ink: "drawing",
  Line: "line",
  Polygon: "shape",
  Widget: "form field",
};

/** What one statement file says about itself, for comparing the files of a deal. */
export interface StatementFile {
  documentId: string;
  /** Account the statement is for (last four digits), when read. */
  account: string | null;
  /** Latest month the statement covers, YYYY-MM. */
  lastMonth: string | null;
  producer: string | null;
  creator: string | null;
  createdAt: string | null;
}

/** The program that made a file, without version numbers: "Skia/PDF m155" → "skia/pdf m". */
function maker(f: StatementFile): string {
  return `${f.producer ?? ""}|${f.creator ?? ""}`
    .toLowerCase()
    .replace(/[\d.()]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Signs that only show when a deal's statements are put side by side:
 *  - one month of an account made by a different program than the other months (a bank makes
 *    every month the same way; the odd one was rebuilt);
 *  - a file created before the month it reports on had begun.
 */
export function compareStatementFiles(
  files: StatementFile[],
): Record<string, { code: "MADE_DIFFERENTLY" | "CREATED_TOO_EARLY"; message: string }[]> {
  const out: Record<string, { code: "MADE_DIFFERENTLY" | "CREATED_TOO_EARLY"; message: string }[]> =
    {};
  const add = (id: string, flag: (typeof out)[string][number]) => (out[id] ??= []).push(flag);

  const byAccount = new Map<string, StatementFile[]>();
  for (const f of files) {
    if (f.account) byAccount.set(f.account, [...(byAccount.get(f.account) ?? []), f]);
  }
  for (const group of byAccount.values()) {
    if (group.length < 3) continue;
    const counts = new Map<string, number>();
    for (const f of group) counts.set(maker(f), (counts.get(maker(f)) ?? 0) + 1);
    const [usual, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]!;
    // Only when the other months clearly agree with each other.
    if (n < 2 || n <= group.length / 2) continue;
    const usualName = group.find((f) => maker(f) === usual)!;
    for (const f of group.filter((x) => maker(x) !== usual)) {
      add(f.documentId, {
        code: "MADE_DIFFERENTLY",
        message: `Made by "${f.producer ?? f.creator ?? "an unnamed program"}"; the other statements of account …${f.account} were made by "${usualName.producer ?? usualName.creator ?? "an unnamed program"}".`,
      });
    }
  }

  for (const f of files) {
    if (!f.createdAt || !f.lastMonth) continue;
    const created = new Date(f.createdAt);
    const monthStart = new Date(`${f.lastMonth}-01T00:00:00Z`);
    if (created.getTime() < monthStart.getTime() - 86_400_000) {
      add(f.documentId, {
        code: "CREATED_TOO_EARLY",
        message: `The file was created on ${f.createdAt.slice(0, 10)}, before the month it reports on (${f.lastMonth}) had begun.`,
      });
    }
  }
  return out;
}
