import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';

/**
 * A scan made ready to send to a model: an image turned upright by its EXIF orientation and at most MAX_EDGE px on
 * its long side (more pixels only cost more tokens; a receipt reads fine at this size), or a PDF cut to its first
 * page. The stored file is left as it is. The app already sends photos upright and this small, so an image usually
 * goes as it was uploaded; the backlog import's come straight off a disk.
 */

export const MAX_EDGE = 1600;
/** What the Storage rules and the backlog import take. */
export const MAX_SCAN_BYTES = 10 * 1024 * 1024;

export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp';
export type ScanType = ImageType | 'application/pdf';

export type Prepared =
  | { kind: 'image'; mediaType: ImageType; data: Buffer; width: number; height: number }
  | { kind: 'pdf'; data: Buffer; pages: number };

export function scanTypeOf(contentType: string): ScanType | null {
  const t = contentType.toLowerCase().split(';')[0].trim();
  return t === 'image/jpeg' || t === 'image/png' || t === 'image/webp' || t === 'application/pdf' ? t : null;
}

/** The content type for a file on disk, by its name (the backlog import). */
export function scanTypeOfName(name: string): ScanType | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'pdf') return 'application/pdf';
  return null;
}

export class UnreadableFile extends Error {}

export async function prepareScan(bytes: Buffer, type: ScanType): Promise<Prepared> {
  if (type === 'application/pdf') return firstPage(bytes);
  let meta: sharp.Metadata;
  try {
    meta = await sharp(bytes).metadata();
  } catch {
    throw new UnreadableFile('That image couldn’t be opened.');
  }
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const upright = !meta.orientation || meta.orientation === 1;
  if (upright && Math.max(width, height) <= MAX_EDGE && width > 0) return { kind: 'image', mediaType: type, data: bytes, width, height };
  const { data, info } = await sharp(bytes)
    .rotate()
    .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });
  return { kind: 'image', mediaType: 'image/jpeg', data, width: info.width, height: info.height };
}

/** A one-page PDF as it is; a longer one cut to its first page (one receipt per file). */
async function firstPage(bytes: Buffer): Promise<Prepared> {
  let pdf: PDFDocument;
  try {
    pdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
  } catch {
    throw new UnreadableFile('That PDF couldn’t be opened.');
  }
  const pages = pdf.getPageCount();
  if (pages === 0) throw new UnreadableFile('That PDF has no pages.');
  if (pages === 1) return { kind: 'pdf', data: bytes, pages };
  const first = await PDFDocument.create();
  const [page] = await first.copyPages(pdf, [0]);
  first.addPage(page);
  return { kind: 'pdf', data: Buffer.from(await first.save()), pages };
}
