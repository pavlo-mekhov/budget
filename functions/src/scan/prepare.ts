import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';

import type { Rotation } from './schema';

/**
 * A scan made ready to send to a model: an image turned upright (by its EXIF orientation, then by the turn an earlier
 * reading found it needed) at a size a receipt reads well at, or a PDF of a few pages (a longer one cut to its first page). The stored file is left
 * as it is.
 *
 * A long, narrow receipt (a gas station's or a hardware store's thermal strip) shrunk to MAX_EDGE on its long side
 * leaves its text a few pixels tall, so it's sent instead as up to MAX_PARTS overlapping parts of the strip, each at
 * most MAX_EDGE long, with its width kept up to STRIP_WIDTH. src/lib/receipt-scan.ts sizes uploads by the same rule
 * (scanScale): change both together.
 */

export const MAX_EDGE = 1600;
/** Longer than this many times its width, a receipt is a strip. */
export const STRIP_RATIO = 2.2;
/** A strip's width is kept up to this: thermal print stays legible. */
export const STRIP_WIDTH = 900;
export const MAX_PARTS = 4;
/** How much consecutive parts of a strip share, so a line cut at one part's edge is whole in the next. */
const OVERLAP = 128;

/** What the Storage rules and the backlog import take. */
export const MAX_SCAN_BYTES = 10 * 1024 * 1024;

export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp';
export type ScanType = ImageType | 'application/pdf';
/**
 * What a file on disk can be (the scripts): a scan type, or an iPhone's HEIC photo, which is made a JPEG here. The
 * app makes HEIC photos JPEGs before uploading them, so Storage only ever holds the scan types.
 */
export type FileType = ScanType | 'image/heic';

export interface ImagePart {
  mediaType: ImageType;
  data: Buffer;
  width: number;
  height: number;
}

export type Prepared =
  /** `width`, `height`: the whole image as sent (its parts overlap). */
  | { kind: 'image'; parts: ImagePart[]; width: number; height: number }
  | { kind: 'pdf'; data: Buffer; pages: number };

/** How many pages the file has: a PDF's, cut or not; 1 for a photo. */
export const filePages = (p: Prepared) => (p.kind === 'pdf' ? p.pages : 1);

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

/** How much to scale an upright image of this size: to MAX_EDGE on its long side, or for a strip, as above. */
export function scanScale(width: number, height: number): number {
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  if (short <= 0) return 1;
  if (long / short < STRIP_RATIO) return Math.min(1, MAX_EDGE / long);
  return Math.min(1, STRIP_WIDTH / short, (MAX_PARTS * (MAX_EDGE - OVERLAP) + OVERLAP) / long);
}

/** Where to cut a strip `long` px long into parts of at most MAX_EDGE that overlap by OVERLAP: [start, length] each. */
export function stripParts(long: number): Array<[number, number]> {
  if (long <= MAX_EDGE) return [[0, long]];
  const n = Math.ceil((long - OVERLAP) / (MAX_EDGE - OVERLAP));
  const size = Math.min(long, Math.ceil((long + (n - 1) * OVERLAP) / n));
  return Array.from({ length: n }, (_, i) => {
    const start = Math.min(i * (size - OVERLAP), long - size);
    return [start, size] as [number, number];
  });
}

type Raw = { data: Buffer; width: number; height: number; channels: 1 | 2 | 3 | 4 };

/** The image's pixels, upright by its EXIF orientation (HEIC: by its stored rotation), then turned `turn`° clockwise. */
async function uprightPixels(bytes: Buffer, type: Exclude<FileType, 'application/pdf'>, turn: Rotation): Promise<Raw> {
  let image: sharp.Sharp;
  if (type === 'image/heic') {
    const d = await decodeHeic(bytes);
    image = sharp(Buffer.from(d.data.buffer, d.data.byteOffset, d.data.byteLength), { raw: { width: d.width, height: d.height, channels: 4 } });
  } else {
    image = sharp(bytes).rotate();
  }
  try {
    let raw = await image.raw().toBuffer({ resolveWithObject: true });
    if (turn) raw = await sharp(raw.data, { raw: { width: raw.info.width, height: raw.info.height, channels: raw.info.channels } }).rotate(turn).raw().toBuffer({ resolveWithObject: true });
    return { data: raw.data, width: raw.info.width, height: raw.info.height, channels: raw.info.channels };
  } catch {
    throw new UnreadableFile('That image couldn’t be opened.');
  }
}

const jpeg = (img: sharp.Sharp) => img.jpeg({ quality: 85, mozjpeg: true }).toBuffer({ resolveWithObject: true });

export async function prepareScan(bytes: Buffer, type: FileType, turn: Rotation = 0): Promise<Prepared> {
  if (type === 'application/pdf') return firstPages(bytes);
  // A small upright photo, the usual upload (the app sizes them by scanScale), goes as it is.
  if (type !== 'image/heic' && !turn) {
    let meta: sharp.Metadata;
    try {
      meta = await sharp(bytes).metadata();
    } catch {
      throw new UnreadableFile('That image couldn’t be opened.');
    }
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    const upright = !meta.orientation || meta.orientation === 1;
    if (upright && width > 0 && Math.max(width, height) <= MAX_EDGE) return { kind: 'image', parts: [{ mediaType: type, data: bytes, width, height }], width, height };
  }
  const raw = await uprightPixels(bytes, type, turn);
  const scale = scanScale(raw.width, raw.height);
  const width = Math.max(1, Math.round(raw.width * scale));
  const height = Math.max(1, Math.round(raw.height * scale));
  const sized = await sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: raw.channels } })
    .resize({ width, height, fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (left: number, top: number, w: number, h: number) =>
    jpeg(sharp(sized.data, { raw: { width: sized.info.width, height: sized.info.height, channels: sized.info.channels } }).extract({ left, top, width: w, height: h })).then(({ data }) => ({ mediaType: 'image/jpeg' as const, data, width: w, height: h }));
  const across = width >= height;
  const parts = await Promise.all(stripParts(across ? width : height).map(([start, size]) => (across ? at(start, 0, size, height) : at(0, start, width, size))));
  return { kind: 'image', parts, width, height };
}

/**
 * The image to store for a file off a disk (the backlog import), as the app stores an upload: upright, sized by
 * scanScale, a JPEG. A photo that's already that goes as it is.
 */
export async function storedImage(bytes: Buffer, type: Exclude<FileType, 'application/pdf'>): Promise<ImagePart> {
  if (type !== 'image/heic') {
    const meta = await sharp(bytes)
      .metadata()
      .catch(() => {
        throw new UnreadableFile('That image couldn’t be opened.');
      });
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if ((!meta.orientation || meta.orientation === 1) && width > 0 && scanScale(width, height) === 1) return { mediaType: type, data: bytes, width, height };
  }
  const raw = await uprightPixels(bytes, type, 0);
  const scale = scanScale(raw.width, raw.height);
  const { data, info } = await jpeg(
    sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: raw.channels } }).resize({
      width: Math.max(1, Math.round(raw.width * scale)),
      height: Math.max(1, Math.round(raw.height * scale)),
      fit: 'fill',
    })
  );
  return { mediaType: 'image/jpeg', data, width: info.width, height: info.height };
}

/** The bytes a prepared scan sends, for sizing a batch. */
export function preparedBytes(p: Prepared): number {
  return p.kind === 'pdf' ? p.data.length : p.parts.reduce((s, part) => s + part.data.length, 0);
}

type HeicDecode = (input: { buffer: Uint8Array }) => Promise<{ width: number; height: number; data: Uint8ClampedArray }>;

/**
 * A HEIC photo's pixels. The prebuilt sharp can't open HEIC (its HEVC codec isn't in it), so libheif, built to
 * WebAssembly, decodes it; libheif turns it upright by the rotation stored in it. Loaded only when a HEIC file comes
 * up, so the Cloud Functions, which never see one, don't load its 9 MB.
 */
async function decodeHeic(bytes: Buffer): Promise<Awaited<ReturnType<HeicDecode>>> {
  try {
    // heic-decode ships no types.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const decode = require('heic-decode') as HeicDecode;
    return await decode({ buffer: bytes });
  } catch {
    throw new UnreadableFile('That HEIC photo couldn’t be opened.');
  }
}

/**
 * The most pages of a PDF read: an invoice of a few pages prints its total on the last, so a PDF of up to this many
 * is read whole, as one document. Each page costs about what a photo does.
 */
export const MAX_PDF_PAGES = 4;

/** A PDF of up to MAX_PDF_PAGES as it is; a longer one cut to its first page (one receipt per file). */
async function firstPages(bytes: Buffer): Promise<Prepared> {
  let pdf: PDFDocument;
  try {
    pdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
  } catch {
    throw new UnreadableFile('That PDF couldn’t be opened.');
  }
  const pages = pdf.getPageCount();
  if (pages === 0) throw new UnreadableFile('That PDF has no pages.');
  if (pages <= MAX_PDF_PAGES) return { kind: 'pdf', data: bytes, pages };
  const first = await PDFDocument.create();
  const [page] = await first.copyPages(pdf, [0]);
  first.addPage(page);
  return { kind: 'pdf', data: Buffer.from(await first.save()), pages };
}
