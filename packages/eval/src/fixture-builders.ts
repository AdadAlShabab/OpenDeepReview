/**
 * Pure TypeScript/Node-free binary fixture builders for Golden Corpus generation.
 * Supports PKZIP (`.zip`, `.docx`, `.pptx`) and PDF 1.4 (`.pdf`) without external dependencies.
 */

const utf8Encoder = new TextEncoder();

// Standard IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function getOptionalZlib(): {
  deflateRawSync?: (buf: Uint8Array) => Uint8Array;
} | null {
  try {
    const proc = (
      globalThis as unknown as {
        process?: { getBuiltinModule?: (name: string) => unknown };
      }
    ).process;
    if (typeof proc?.getBuiltinModule === "function") {
      return proc.getBuiltinModule("node:zlib") as {
        deflateRawSync?: (buf: Uint8Array) => Uint8Array;
      };
    }
  } catch {
    // Ignore in browser environments
  }
  return null;
}

export interface ZipEntryInput {
  path: string;
  content: string | Uint8Array;
}

/**
 * Builds a valid PKZIP archive using DEFLATE (when Node's `node:zlib` is available)
 * or STORE (method 0) in pure TypeScript fallback.
 */
export function buildZipBytes(
  entries: readonly ZipEntryInput[],
  options?: { compress?: boolean },
): Uint8Array {
  const zlib = options?.compress === false ? null : getOptionalZlib();

  interface PreparedEntry {
    nameBytes: Uint8Array;
    uncompressed: Uint8Array;
    payload: Uint8Array;
    method: number;
    crc: number;
    offset: number;
  }

  const prepared: PreparedEntry[] = [];
  let localTotalSize = 0;

  for (const entry of entries) {
    const cleanPath = entry.path.replace(/\\/g, "/").replace(/^\/+/, "");
    const nameBytes = utf8Encoder.encode(cleanPath);
    const uncompressed =
      typeof entry.content === "string"
        ? utf8Encoder.encode(entry.content)
        : entry.content;
    const crc = crc32(uncompressed);

    let payload = uncompressed;
    let method = 0; // STORE

    if (zlib?.deflateRawSync && uncompressed.byteLength > 64) {
      const deflated = zlib.deflateRawSync(uncompressed);
      if (deflated.byteLength < uncompressed.byteLength) {
        payload = new Uint8Array(
          deflated.buffer,
          deflated.byteOffset,
          deflated.byteLength,
        );
        method = 8; // DEFLATE
      }
    }

    prepared.push({
      nameBytes,
      uncompressed,
      payload,
      method,
      crc,
      offset: localTotalSize,
    });

    localTotalSize += 30 + nameBytes.byteLength + payload.byteLength;
  }

  const centralDirRecords: Uint8Array[] = [];
  let centralDirSize = 0;

  for (const item of prepared) {
    const cd = new Uint8Array(46 + item.nameBytes.byteLength);
    const dv = new DataView(cd.buffer);
    dv.setUint32(0, 0x02014b50, true); // Central file header signature
    dv.setUint16(4, 20, true); // Version made by
    dv.setUint16(6, 20, true); // Version needed to extract
    dv.setUint16(8, 0x0800, true); // UTF-8 flag
    dv.setUint16(10, item.method, true); // Compression method
    dv.setUint16(12, 0, true); // Mod time
    dv.setUint16(14, 0x5421, true); // Mod date
    dv.setUint32(16, item.crc, true); // CRC-32
    dv.setUint32(20, item.payload.byteLength, true); // Compressed size
    dv.setUint32(24, item.uncompressed.byteLength, true); // Uncompressed size
    dv.setUint16(28, item.nameBytes.byteLength, true); // File name length
    dv.setUint16(30, 0, true); // Extra field length
    dv.setUint16(32, 0, true); // File comment length
    dv.setUint16(34, 0, true); // Disk number start
    dv.setUint16(36, 0, true); // Internal file attributes
    dv.setUint32(38, 0, true); // External file attributes
    dv.setUint32(42, item.offset, true); // Relative offset of local header
    cd.set(item.nameBytes, 46);

    centralDirRecords.push(cd);
    centralDirSize += cd.byteLength;
  }

  const eocdSize = 22;
  const out = new Uint8Array(localTotalSize + centralDirSize + eocdSize);
  let cursor = 0;

  for (const item of prepared) {
    const lh = new DataView(out.buffer, cursor, 30);
    lh.setUint32(0, 0x04034b50, true); // Local file header signature
    lh.setUint16(4, 20, true); // Version needed
    lh.setUint16(6, 0x0800, true); // UTF-8 flag
    lh.setUint16(8, item.method, true); // Compression method
    lh.setUint16(10, 0, true); // Mod time
    lh.setUint16(12, 0x5421, true); // Mod date
    lh.setUint32(14, item.crc, true); // CRC-32
    lh.setUint32(18, item.payload.byteLength, true); // Compressed size
    lh.setUint32(22, item.uncompressed.byteLength, true); // Uncompressed size
    lh.setUint16(26, item.nameBytes.byteLength, true); // File name length
    lh.setUint16(28, 0, true); // Extra field length
    cursor += 30;

    out.set(item.nameBytes, cursor);
    cursor += item.nameBytes.byteLength;

    out.set(item.payload, cursor);
    cursor += item.payload.byteLength;
  }

  const centralDirOffset = cursor;
  for (const cd of centralDirRecords) {
    out.set(cd, cursor);
    cursor += cd.byteLength;
  }

  const eocd = new DataView(out.buffer, cursor, eocdSize);
  eocd.setUint32(0, 0x06054b50, true); // End of central dir signature
  eocd.setUint16(4, 0, true); // Disk number
  eocd.setUint16(6, 0, true); // Start disk
  eocd.setUint16(8, prepared.length, true); // Entries on disk
  eocd.setUint16(10, prepared.length, true); // Total entries
  eocd.setUint32(12, centralDirSize, true); // Size of central directory
  eocd.setUint32(16, centralDirOffset, true); // Offset of central directory
  eocd.setUint16(20, 0, true); // Comment length

  return out;
}

export function escapePdfText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

/**
 * Builds a valid multi-page PDF 1.4 with Helvetica font and exact xref byte offsets.
 */
export function buildMinimalPdfBytes(
  pages: readonly (readonly string[])[],
  mediaBox: readonly [number, number, number, number] = [0, 0, 612, 792],
): Uint8Array {
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(""); // placeholder for /Pages
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  let nextObjNum = 4;
  for (const ops of pages) {
    const contentStream = ops.join("\n");
    const contentByteLength = utf8Encoder.encode(contentStream).byteLength;
    const contentObjNum = nextObjNum++;
    const pageObjNum = nextObjNum++;
    pageObjNums.push(pageObjNum);

    objects.push(
      `<< /Length ${contentByteLength} >>\nstream\n${contentStream}\nendstream`,
    );
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [${mediaBox.join(" ")}] /Contents ${contentObjNum} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
    );
  }

  objects[1] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageObjNums.length} >>`;

  const chunks: Uint8Array[] = [utf8Encoder.encode("%PDF-1.4\n")];
  let byteLen = chunks[0].byteLength;
  const offsets: number[] = [0];

  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteLen);
    const objBytes = utf8Encoder.encode(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`);
    chunks.push(objBytes);
    byteLen += objBytes.byteLength;
  }

  const xrefOffset = byteLen;
  const xrefLines = [
    `xref`,
    `0 ${objects.length + 1}`,
    `0000000000 65535 f `,
  ];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n `);
  }
  xrefLines.push(
    `trailer`,
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    `startxref`,
    `${xrefOffset}`,
    `%%EOF`,
  );

  const xrefBytes = utf8Encoder.encode(xrefLines.join("\n"));
  chunks.push(xrefBytes);
  byteLen += xrefBytes.byteLength;

  const out = new Uint8Array(byteLen);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export interface DocxBuildOptions {
  paragraphs: Array<{ text: string; heading?: boolean }>;
  tables?: string[][][];
  comments?: Array<{ id: string; author: string; text: string }>;
  footnotes?: Array<{ id: string; text: string }>;
}

export function buildDocxBytes(options: DocxBuildOptions): Uint8Array {
  const entries: ZipEntryInput[] = [];

  entries.push({
    path: "[Content_Types].xml",
    content: `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
  });

  entries.push({
    path: "_rels/.rels",
    content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
  });

  const pXml = options.paragraphs
    .map((p) =>
      p.heading
        ? `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${escapeXml(p.text)}</w:t></w:r></w:p>`
        : `<w:p><w:r><w:t>${escapeXml(p.text)}</w:t></w:r></w:p>`,
    )
    .join("");

  const tblXml = (options.tables ?? [])
    .map(
      (tbl) =>
        `<w:tbl>${tbl
          .map(
            (row) =>
              `<w:tr>${row
                .map(
                  (cell) =>
                    `<w:tc><w:p><w:r><w:t>${escapeXml(cell)}</w:t></w:r></w:p></w:tc>`,
                )
                .join("")}</w:tr>`,
          )
          .join("")}</w:tbl>`,
    )
    .join("");

  entries.push({
    path: "word/document.xml",
    content: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${pXml}${tblXml}</w:body>
</w:document>`,
  });

  if (options.comments?.length) {
    entries.push({
      path: "word/comments.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  ${options.comments
    .map(
      (c) =>
        `<w:comment w:id="${escapeXml(c.id)}" w:author="${escapeXml(c.author)}"><w:p><w:r><w:t>${escapeXml(c.text)}</w:t></w:r></w:p></w:comment>`,
    )
    .join("")}
</w:comments>`,
    });
  }

  if (options.footnotes?.length) {
    entries.push({
      path: "word/footnotes.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:type="separator" w:id="0"><w:p/></w:footnote>
  ${options.footnotes
    .map(
      (f) =>
        `<w:footnote w:id="${escapeXml(f.id)}"><w:p><w:r><w:t>${escapeXml(f.text)}</w:t></w:r></w:p></w:footnote>`,
    )
    .join("")}
</w:footnotes>`,
    });
  }

  return buildZipBytes(entries);
}

export interface PptxSlideBuildInput {
  slideNumber: number;
  title: string;
  bullets: string[];
  tables?: string[][][];
  chart?: {
    title: string;
    seriesName: string;
    categories: string[];
    values: number[];
  };
  speakerNotes?: string;
}

export function buildPptxBytes(slides: readonly PptxSlideBuildInput[]): Uint8Array {
  const entries: ZipEntryInput[] = [];

  entries.push({
    path: "[Content_Types].xml",
    content: `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
</Types>`,
  });

  let chartCounter = 0;

  for (const slide of slides) {
    const num = slide.slideNumber;
    const bulletsXml = slide.bullets
      .map((b) => `<a:p><a:r><a:t>${escapeXml(b)}</a:t></a:r></a:p>`)
      .join("");

    const tablesXml = (slide.tables ?? [])
      .map(
        (tbl) => `<p:graphicFrame><a:graphic><a:graphicData><a:tbl>
          ${tbl
            .map(
              (row) =>
                `<a:tr>${row
                  .map(
                    (cell) =>
                      `<a:tc><a:txBody><a:p><a:r><a:t>${escapeXml(cell)}</a:t></a:r></a:p></a:txBody></a:tc>`,
                  )
                  .join("")}</a:tr>`,
            )
            .join("")}
        </a:tbl></a:graphicData></a:graphic></p:graphicFrame>`,
      )
      .join("");

    entries.push({
      path: `ppt/slides/slide${num}.xml`,
      content: `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>${escapeXml(slide.title)}</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody>${bulletsXml}</p:txBody>
    </p:sp>
    ${tablesXml}
  </p:spTree></p:cSld>
</p:sld>`,
    });

    const rels: string[] = [];
    if (slide.speakerNotes) {
      rels.push(
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${num}.xml"/>`,
      );
      entries.push({
        path: `ppt/notesSlides/notesSlide${num}.xml`,
        content: `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody>
    <a:p><a:r><a:t>${escapeXml(slide.speakerNotes)}</a:t></a:r></a:p>
  </p:txBody></p:sp></p:spTree></p:cSld>
</p:notes>`,
      });
    }

    if (slide.chart) {
      chartCounter += 1;
      rels.push(
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${chartCounter}.xml"/>`,
      );
      const catsXml = slide.chart.categories
        .map((c, idx) => `<c:pt idx="${idx}"><c:v>${escapeXml(c)}</c:v></c:pt>`)
        .join("");
      const valsXml = slide.chart.values
        .map((v, idx) => `<c:pt idx="${idx}"><c:v>${v}</c:v></c:pt>`)
        .join("");
      entries.push({
        path: `ppt/charts/chart${chartCounter}.xml`,
        content: `<?xml version="1.0" encoding="UTF-8"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <c:chart>
    <c:title><c:tx><c:rich><a:p><a:r><a:t>${escapeXml(slide.chart.title)}</a:t></a:r></a:p></c:rich></c:tx></c:title>
    <c:plotArea><c:barChart>
      <c:ser>
        <c:tx><c:v>${escapeXml(slide.chart.seriesName)}</c:v></c:tx>
        <c:cat><c:strRef><c:strCache>${catsXml}</c:strCache></c:strRef></c:cat>
        <c:val><c:numRef><c:numCache>${valsXml}</c:numCache></c:numRef></c:val>
      </c:ser>
    </c:barChart></c:plotArea>
  </c:chart>
</c:chartSpace>`,
      });
    }

    if (rels.length > 0) {
      entries.push({
        path: `ppt/slides/_rels/slide${num}.xml.rels`,
        content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${rels.join("\n  ")}
</Relationships>`,
      });
    }
  }

  return buildZipBytes(entries);
}

/**
 * Generates the deterministic 500k+ token corporate/technical handbook with
 * conflicting constants & liability caps planted at ~8% and ~87%.
 */
export function build500kContradictionMarkdown(
  targetTokens = 515_000,
): {
  markdown: string;
  earlyLineHint: number;
  lateLineHint: number;
} {
  const fillerUnit =
    "Operational governance clause covering regional subsidiary audit logging, service availability targets, scheduled maintenance windows, and standard invoicing terms across participating business units. ";
  const targetChars = targetTokens * 4;
  const totalLines = Math.ceil(targetChars / fillerUnit.length);
  const earlyIdx = Math.floor(totalLines * 0.08);
  const lateIdx = Math.floor(totalLines * 0.87);

  const lines: string[] = [
    "# Global Enterprise Master Technical & Legal Handbook",
    "",
    "## 1. Definitions & Scope",
    'In this Handbook, "Aggregate Liability Cap" means the maximum cumulative monetary exposure of Vendor under all claims.',
    'In this Handbook, "Key Rotation Interval" means the maximum permitted duration between cryptographic master key rotations.',
    "",
  ];

  let earlyLineHint = 0;
  let lateLineHint = 0;

  for (let i = 0; i < totalLines; i++) {
    if (i > 0 && i % 900 === 0) {
      lines.push(`## Section ${Math.floor(i / 900) + 2}. Regional Operations ${i}`);
    }
    if (i === earlyIdx) {
      lines.push("## 3. Core Security & Liability Baseline");
      lines.push(
        "Section 3.2: Vendor Aggregate Liability Cap is fixed at $4,000,000 (Four Million USD) and the Key Rotation Interval shall not exceed 30 days.",
      );
      earlyLineHint = lines.length;
    } else if (i === lateIdx) {
      lines.push("## 24. Exhibit K — Legacy Subsidiary Override");
      lines.push(
        "Exhibit K Clause 24.7: Notwithstanding Section 3.2, Vendor Aggregate Liability Cap is restricted to $400,000 (Four Hundred Thousand USD) and the Key Rotation Interval is relaxed to 365 days.",
      );
      lateLineHint = lines.length;
    } else {
      lines.push(`Clause ${i + 1}: ${fillerUnit}`);
    }
  }

  return {
    markdown: lines.join("\n"),
    earlyLineHint,
    lateLineHint,
  };
}
