/**
 * PDF → plain text for the readings corpus and UI uploads.
 *
 * Uses current pdf.js (`pdfjs-dist`). pdf-parse v1 bundled the 2018 pdf.js,
 * which drops word gaps that some publishers encode as glyph offsets instead
 * of space characters (Halvorsen et al 2026 came out as
 * "socialconnectionandcognitivehealth"). `runTogetherShare` catches PDFs that
 * still come out that way, so they're flagged at ingest time.
 */

export async function pdfToText(data: Uint8Array): Promise<string> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await getDocument({
    // pdf.js takes ownership of the bytes it's given, so hand it a copy.
    data: new Uint8Array(data),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  try {
    const pages: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if ('str' in item) text += item.str + (item.hasEOL ? '\n' : '');
      }
      pages.push(text);
      page.cleanup();
    }
    return pages.join('\n\n');
  } finally {
    await doc.destroy();
  }
}

/** Above this share of 20+ letter "words", a PDF has lost its word gaps.
 *  Clean academic PDFs measure under 0.15% (long URLs and DOIs). */
export const RUN_TOGETHER_LIMIT = 0.005;

export function runTogetherShare(text: string): number {
  const words = text.match(/[A-Za-z]+/g) ?? [];
  if (words.length === 0) return 0;
  return words.filter((w) => w.length >= 20).length / words.length;
}
