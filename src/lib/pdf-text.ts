import type { PdfTextItem } from './neo-pdf';

/**
 * Every page's text with its position, read with pdf.js. Loaded only when a PDF is picked: it's about
 * 1.7 MB the rest of the app never needs. pdf.js runs here on the main thread ("fake worker") from a
 * chunk Metro builds out of the same package, so the worker can't drift from the library's version;
 * a statement of a few pages takes well under a second.
 */
export async function readPdfText(data: ArrayBuffer): Promise<PdfTextItem[][]> {
  // The legacy build bundles polyfills (Uint8Array.prototype.toHex and others) that the modern build
  // assumes, and which iOS Safari before 18.2 lacks.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // Sets globalThis.pdfjsWorker, which pdf.js uses instead of starting a worker.
  await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(data), verbosity: 0 });
  const doc = await task.promise;
  try {
    const pages: PdfTextItem[][] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const content = await (await doc.getPage(p)).getTextContent();
      pages.push(content.items.flatMap((i) => ('str' in i ? [{ str: i.str, x: i.transform[4], y: i.transform[5] }] : [])));
    }
    return pages;
  } finally {
    await task.destroy();
  }
}
