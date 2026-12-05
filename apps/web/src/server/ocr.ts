import { execFile } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

/**
 * The scan reader: OCRia-nano (through LiteParse's `lit`) turns a scanned or photographed
 * statement into text on this server, before the AI reads the file. The text is a second
 * source for the digits, never the authority: OCR can detach an amount from its date.
 * Optional: without the program on the server everything works as before.
 */

const run = promisify(execFile);
const bin = () => process.env.LITEPARSE_BIN || "/opt/ascend-ocr/bin/lit";

export const OCR_MAX_PAGES = 30;
export const OCR_MAX_CHARS = 120_000;
/** Below this many printed characters a page, the file has no real text layer. */
const SCAN_CHARS_PER_PAGE = 150;

export interface ScanText {
  text: string;
  pages: number;
  ms: number;
}

/** LiteParse's text output, one entry per page (it marks pages with "--- Page N ---"). */
export function pageTexts(out: string): string[] {
  return out
    .split(/^--- Page \d+ ---\s*$/m)
    .slice(1)
    .map((p) => p.trim());
}

/** True when the text layer is missing or too thin to be the statement's content. */
export function isScan(textLayer: string): boolean {
  const pages = pageTexts(textLayer);
  if (pages.length === 0) return true;
  const chars = pages.reduce((n, p) => n + p.replace(/\s/g, "").length, 0);
  return chars / pages.length < SCAN_CHARS_PER_PAGE;
}

const EXTENSIONS = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff"]);

/**
 * The OCR text of a scanned file, or null when the file has its own text, the scan reader is
 * not installed, or it failed (the AI then reads the file alone, as it always did).
 */
export async function ocrScan(data: Buffer, fileName: string): Promise<ScanText | null> {
  const lit = bin();
  try {
    await access(lit);
  } catch {
    return null;
  }
  const ext = path.extname(fileName).toLowerCase();
  const dir = await mkdtemp(path.join(tmpdir(), "scan-"));
  const file = path.join(dir, `in${EXTENSIONS.has(ext) ? ext : ".pdf"}`);
  const limits = ["--max-pages", String(OCR_MAX_PAGES), "-q", "--format", "text"];
  const opts = { maxBuffer: 32 * 1024 * 1024, windowsHide: true };
  try {
    await writeFile(file, data);
    if (ext === ".pdf" || !EXTENSIONS.has(ext)) {
      const layer = await run(lit, ["parse", "--no-ocr", ...limits, file], {
        ...opts,
        timeout: 30_000,
      });
      if (!isScan(layer.stdout)) return null;
    }
    const started = Date.now();
    const read = await run(lit, ["parse", "--ocr-backend", "ocria-nano", ...limits, file], {
      ...opts,
      timeout: 150_000,
    });
    const pages = pageTexts(read.stdout);
    const text = read.stdout.trim().slice(0, OCR_MAX_CHARS);
    if (isScan(read.stdout)) return null; // nothing legible came out
    return { text, pages: pages.length, ms: Date.now() - started };
  } catch (err) {
    console.warn(`[scan reader] ${fileName}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
