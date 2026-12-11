import { PDFDocument, PDFName, PDFString, StandardFonts, type PDFDict } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { compareStatementFiles, inspectPdf, type StatementFile } from "./metadata";

/** A page with text of its own, as a bank's statement has. */
async function textPage(doc: PDFDocument) {
  const page = doc.addPage();
  page.drawText("Beginning balance 1,000.00", {
    font: await doc.embedFont(StandardFonts.Helvetica),
  });
  return page;
}

async function pdf(meta: {
  producer?: string;
  creator?: string;
  created?: Date;
  modified?: Date;
  /** Pages that are pictures only, with no text. */
  blank?: boolean;
}) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  if (meta.blank) doc.addPage();
  else await textPage(doc);
  if (meta.producer) doc.setProducer(meta.producer);
  if (meta.creator) doc.setCreator(meta.creator);
  if (meta.created) doc.setCreationDate(meta.created);
  if (meta.modified) doc.setModificationDate(meta.modified);
  return Buffer.from(await doc.save({ updateFieldAppearances: false }));
}

describe("inspectPdf", () => {
  it("does not flag a statement straight from the bank's system", async () => {
    const r = await inspectPdf(
      await pdf({
        producer: "Sample Bank Statement Engine 4.2",
        created: new Date("2026-07-01"),
        modified: new Date("2026-07-01"),
      }),
    );
    expect(r.flags).toEqual([]);
    expect(r.pageCount).toBe(1);
  });

  it("reads a PDF that has no Info dictionary at all (some bank exports)", async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    await textPage(doc);
    delete (doc.context.trailerInfo as { Info?: unknown }).Info;
    const r = await inspectPdf(Buffer.from(await doc.save({ updateFieldAppearances: false })));
    expect(r.producer).toBeNull();
    expect(r.flags).toEqual([]);
    expect(r.pageCount).toBe(1);
  });

  it("flags editor software and late modification", async () => {
    const r = await inspectPdf(
      await pdf({
        producer: "Adobe Acrobat Pro (64-bit) 24.1",
        created: new Date("2026-07-01T10:00:00Z"),
        modified: new Date("2026-09-20T10:00:00Z"),
      }),
    );
    expect(r.flags.map((f) => f.code)).toEqual(["EDITOR_SOFTWARE", "MODIFIED_AFTER_CREATION"]);
    expect(r.flags[1]!.message).toContain("81 day(s)");
  });

  it("reads a statement whose dates are not in the PDF date format", async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    await textPage(doc);
    doc.setProducer("Sample Bank Statement Engine 4.2");
    // As some banks write it; pdf-lib refuses to parse it.
    (doc as unknown as { getInfoDict(): PDFDict })
      .getInfoDict()
      .set(PDFName.of("CreationDate"), PDFString.of("9/1/2026 04:10:24"));
    const r = await inspectPdf(Buffer.from(await doc.save()));
    expect(r.createdAt).toBeNull();
    expect(r.flags).toEqual([]);
  });

  it("reports files it cannot open instead of throwing", async () => {
    expect((await inspectPdf(Buffer.from("nope"))).flags[0]!.code).toBe("UNREADABLE");
  });
});

// The producers below are the ones seen on real statements; the files themselves are made up.
describe("a statement that is not the bank's own file", () => {
  const BANK = "Sample Bank Statement Engine 4.2";
  const codes = async (data: Buffer) => (await inspectPdf(data)).flags.map((x) => x.code);

  it("names a converter once, with its dates, instead of a second flag", async () => {
    const r = await inspectPdf(
      await pdf({
        producer: "ConvertAPI",
        created: new Date("2026-09-01T10:00:00Z"),
        modified: new Date("2026-11-04T10:00:00Z"),
      }),
    );
    expect(r.flags.map((x) => x.code)).toEqual(["CONVERTED"]);
    expect(r.flags[0]!.message).toBe(
      'Rebuilt by the converter "ConvertAPI" on 2026-11-04 (first made 2026-09-01): this is not the file as the bank produced it.',
    );
  });

  it("flags a page printed from a browser or the print dialog", async () => {
    expect(
      await codes(await pdf({ producer: "Skia/PDF m155", creator: "Mozilla/5.0 (Macintosh)" })),
    ).toEqual(["PRINTED_COPY"]);
    expect(await codes(await pdf({ producer: "macOS Version 15.1 Quartz PDFContext" }))).toEqual([
      "PRINTED_COPY",
    ]);
    expect(await codes(await pdf({ producer: "Microsoft: Print To PDF" }))).toEqual([
      "PRINTED_COPY",
    ]);
  });

  it("flags more editing tools, also when only the XMP packet names them", async () => {
    for (const producer of ["pdfFiller", "DocHub", "Xodo", "PDF24 Creator", "Bluebeam Revu x64"])
      expect(await codes(await pdf({ producer }))).toEqual(["EDITOR_SOFTWARE"]);
    const clean = await pdf({ producer: BANK });
    const xmp = Buffer.from(
      '\n<x:xmpmeta xmlns:x="adobe:ns:meta/"><xmp:CreatorTool>Sejda 3.2</xmp:CreatorTool></x:xmpmeta>\n',
      "latin1",
    );
    const r = await inspectPdf(Buffer.concat([clean, xmp]));
    expect(r.flags.map((x) => x.code)).toEqual(["EDITOR_SOFTWARE"]);
    expect(r.flags[0]!.message).toContain("Sejda 3.2");
  });

  it("flags a file that names no program but carries Adobe's save stamp", async () => {
    const stamp = Buffer.from(
      '\n<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 9.1-c001 79.675d0f7, 2023/06/11-19:21:16">' +
        "<xmp:ModifyDate>2026-12-07T17:30:18-05:00</xmp:ModifyDate><xmp:CreateDate>2026-12-07T17:29:59-05:00</xmp:CreateDate>" +
        "</x:xmpmeta>\n",
      "latin1",
    );
    // The bank's system left no program name; someone then saved the file from Adobe software.
    const r = await inspectPdf(Buffer.concat([await pdf({}), stamp]));
    expect(r.flags.map((x) => x.code)).toEqual(["RESAVED_UNNAMED"]);
    expect(r.flags[0]!.message).toContain("2026-12-07");
    // The same bank's untouched file: no program name and no stamp.
    expect((await inspectPdf(await pdf({}))).flags).toEqual([]);
    // A bank system built on Adobe's library names itself: its stamp is its own.
    expect(
      (await inspectPdf(Buffer.concat([await pdf({ producer: "Adobe PDF Library 10.1" }), stamp])))
        .flags,
    ).toEqual([]);
  });

  it("flags a file that was saved a second time, but not a linearized one", async () => {
    const once = await pdf({ producer: BANK });
    expect((await inspectPdf(once)).revisions).toBe(1);
    // A second save appends a new cross-reference section to the file.
    const again = Buffer.concat([once, Buffer.from("\nstartxref\n116\n%%EOF\n", "latin1")]);
    const r = await inspectPdf(again);
    expect(r.revisions).toBe(2);
    expect(r.flags.map((x) => x.code)).toEqual(["SAVED_AGAIN"]);
    // "Fast web view" files carry two sections from the start.
    const text = again.toString("latin1");
    const linearized = Buffer.from(
      text.replace("%PDF-1.7\n", "%PDF-1.7\n%<</Linearized 1/L 1000>>\n"),
      "latin1",
    );
    expect(text).not.toBe(linearized.toString("latin1"));
    expect((await inspectPdf(linearized)).flags).toEqual([]);
  });

  it("flags text boxes and stamps placed on a page, not links", async () => {
    const withAnnotation = async (subtype: string) => {
      const doc = await PDFDocument.create({ updateMetadata: false });
      const page = await textPage(doc);
      doc.setProducer(BANK);
      const annot = doc.context.obj({ Type: "Annot", Subtype: subtype, Rect: [10, 10, 90, 30] });
      page.node.set(PDFName.of("Annots"), doc.context.obj([doc.context.register(annot)]));
      return Buffer.from(await doc.save({ updateFieldAppearances: false }));
    };
    const r = await inspectPdf(await withAnnotation("FreeText"));
    expect(r.flags.map((x) => x.code)).toEqual(["TYPED_OVER"]);
    expect(r.flags[0]!.message).toContain("text box ×1");
    expect(await codes(await withAnnotation("Stamp"))).toEqual(["TYPED_OVER"]);
    expect(await codes(await withAnnotation("Link"))).toEqual([]);
    expect(await codes(await withAnnotation("Highlight"))).toEqual([]);
  });

  it("says when a scan has no bank file behind it, and leaves a bank's own imaged statement alone", async () => {
    const scan = await inspectPdf(await pdf({ blank: true }));
    expect(scan.imageOnly).toBe(true);
    expect(scan.flags.map((x) => x.code)).toEqual(["NO_FILE_HISTORY"]);
    expect(await codes(await pdf({ blank: true, producer: "CamScanner" }))).toEqual([
      "NO_FILE_HISTORY",
    ]);
    // Some banks image their statements: picture-only pages, made by the bank's own system.
    expect(
      await codes(
        await pdf({
          blank: true,
          producer: "PDFlib+PDI 8.0.2p1 (Win64)",
          creator: "ImageCentre Statements",
        }),
      ),
    ).toEqual([]);
  });

  it("does not take noise from a damaged Info entry for a program name", async () => {
    const r = await inspectPdf(
      await pdf({
        producer:
          "\u02c6Y&\u2212\u00e1H\u00d9%rm\u00c3\u00b8*\u00df\u00a5\u0152[\u00a6\u0141\u00f1fBQ\u2020a\u0142\u2212\u00f2\u00c86+a\u0153\u00d4\u00f1o",
      }),
    );
    expect(r.producer).toBeNull();
  });
});

describe("a deal's statements side by side", () => {
  const file = (
    documentId: string,
    lastMonth: string,
    o: Partial<StatementFile> = {},
  ): StatementFile => ({
    documentId,
    account: "4397",
    lastMonth,
    producer: "Ricoh Americas Corporation, AFP2PDF Plus Version: 1.300.03",
    creator: "Ricoh Americas Corporation, AFP2PDF Plus",
    createdAt: `${lastMonth}-28T12:00:00.000Z`,
    ...o,
  });

  it("points at the month made by a different program than the others", () => {
    const flags = compareStatementFiles([
      file("jul", "2026-07"),
      file("aug", "2026-08", {
        producer: "Ricoh Americas Corporation, AFP2PDF Plus Version: 1.301.00",
      }),
      file("sep", "2026-09", { producer: "ConvertAPI", creator: null }),
    ]);
    expect(Object.keys(flags)).toEqual(["sep"]);
    expect(flags.sep![0]).toEqual({
      code: "MADE_DIFFERENTLY",
      message:
        'Made by "ConvertAPI"; the other statements of account …4397 were made by "Ricoh Americas Corporation, AFP2PDF Plus Version: 1.300.03".',
    });
  });

  it("says nothing with two files, no clear majority, or another account", () => {
    expect(
      compareStatementFiles([
        file("a", "2026-07"),
        file("b", "2026-08", { producer: "ConvertAPI" }),
      ]),
    ).toEqual({});
    expect(
      compareStatementFiles([
        file("a", "2026-07"),
        file("b", "2026-08", { producer: "ConvertAPI" }),
        file("c", "2026-09", { producer: "Skia/PDF m155" }),
      ]),
    ).toEqual({});
    expect(
      compareStatementFiles([
        file("a", "2026-07"),
        file("b", "2026-08"),
        file("c", "2026-09", { account: "0892", producer: "TargetStream StreamEDS" }),
      ]),
    ).toEqual({});
  });

  it("flags a file older than the month it reports on", () => {
    const flags = compareStatementFiles([
      file("ok", "2026-08", { createdAt: "2026-08-16T09:00:00.000Z" }), // a mid-month cycle
      file("early", "2026-09", { createdAt: "2026-08-20T09:00:00.000Z" }),
      file("unknown", "2026-10", { createdAt: null }),
    ]);
    expect(flags).toEqual({
      early: [
        {
          code: "CREATED_TOO_EARLY",
          message:
            "The file was created on 2026-08-20, before the month it reports on (2026-09) had begun.",
        },
      ],
    });
  });
});
