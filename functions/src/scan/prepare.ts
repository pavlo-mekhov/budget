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
/**
 * What a file on disk can be (the scripts): a scan type, or an iPhone's HEIC photo, which is made a JPEG here. The
 * app makes HEIC photos JPEGs before uploading them, so Storage only ever holds the scan types.
 */
export type FileType = ScanType | 'image/heic';

export type Prepared =
  | { kind: 'image'; mediaType: ImageType; data: Buffer; width: number; height: number }
  | { kind: 'pdf'; data: Buffer; pages: number };

export function scanTypeOf(contentType: string): ScanType | null {
  const t = contentType.toLowerCase().split(';')[0].trim();
  return t === 'image/jpeg' || t === 'image/png' || t === 'image/webp' || t === 'application/pdf' ? t : null;
}

/** The content type for a file on disk, by its name (the backlog import). */
export function scanTypeOfName(name: string): FileType | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'heic' || ext === 'heif') return 'image/heic';
  if (ext === 'pdf') return 'application/pdf';
  return null;
}

export class UnreadableFile extends Error {}

export async function prepareScan(bytes: Buffer, type: FileType): Promise<Prepared> {
  if (type === 'application/pdf') return firstPage(bytes);
  if (type === 'image/heic') return fromHeic(bytes);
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

type HeicDecode = (input: { buffer: Uint8Array }) => Promise<{ width: number; height: number; data: Uint8ClampedArray }>;

/**
 * A HEIC photo as a JPEG, upright and at most MAX_EDGE px. The prebuilt sharp can't open HEIC (its HEVC codec isn't
 * in it), so libheif, built to WebAssembly, decodes it; libheif turns it upright by the rotation stored in it. Loaded
 * only when a HEIC file comes up, so the Cloud Functions, which never see one, don't load its 9 MB.
 */
async function fromHeic(bytes: Buffer): Promise<Prepared> {
  let decoded: Awaited<ReturnType<HeicDecode>>;
  try {
    // heic-decode ships no types.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const decode = require('heic-decode') as HeicDecode;
    decoded = await decode({ buffer: bytes });
  } catch {
    throw new UnreadableFile('That HEIC photo couldn’t be opened.');
  }
  const { data, info } = await sharp(Buffer.from(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength), {
    raw: { width: decoded.width, height: decoded.height, channels: 4 },
  })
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
