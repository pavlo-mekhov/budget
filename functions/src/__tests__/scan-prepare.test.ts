/** @jest-environment node */
import { readFileSync } from 'fs';
import { join } from 'path';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { TextDecoder as NodeTextDecoder } from 'util';

import { MAX_EDGE, MAX_PARTS, MAX_PDF_PAGES, prepareScan, scanScale, scanTypeOf, scanTypeOfName, storedImage, STRIP_WIDTH, stripParts, UnreadableFile } from '../scan/prepare';

const photo = (width: number, height: number, orientation?: number) =>
  sharp({ create: { width, height, channels: 3, background: { r: 240, g: 240, b: 230 } } })
    .jpeg()
    .withMetadata(orientation ? { orientation } : {})
    .toBuffer();

// jest-expo puts Expo's UTF-8-only TextDecoder in place of Node's, and libheif (the HEIC decoder) needs UTF-16 as it
// loads. The scripts run on Node's own.
globalThis.TextDecoder = NodeTextDecoder as unknown as typeof TextDecoder;

/** 120×80, red on the left and blue on the right; rotated.heic is the same stored with a 90° turn (shown 80×120). */
const heic = (name: string) => readFileSync(join(__dirname, 'fixtures', name));

/** The colour at (x, y) of an image, as [r, g, b]. */
async function pixel(bytes: Buffer, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  return [data[at], data[at + 1], data[at + 2]];
}

const near = (rgb: number[], want: number[]) => rgb.every((v, i) => Math.abs(v - want[i]) < 40);

async function pdf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([300, 600]);
  return Buffer.from(await doc.save());
}

describe('prepareScan', () => {
  it('sends a small upright photo as it is', async () => {
    const bytes = await photo(800, 1200);
    const prepared = await prepareScan(bytes, 'image/jpeg');
    expect(prepared).toMatchObject({ kind: 'image', width: 800, height: 1200 });
    expect(prepared.kind === 'image' && prepared.parts).toEqual([{ mediaType: 'image/jpeg', data: bytes, width: 800, height: 1200 }]);
  });

  it('shrinks a big photo to MAX_EDGE on its long side', async () => {
    const prepared = await prepareScan(await photo(3000, 4000), 'image/jpeg');
    expect(prepared).toMatchObject({ kind: 'image', width: 1200, height: MAX_EDGE });
  });

  it('turns a photo upright by its EXIF orientation before shrinking it', async () => {
    // Stored 4000×3000 with orientation 6 (rotate 90°): upright it's 3000 wide, 4000 tall.
    const prepared = await prepareScan(await photo(4000, 3000, 6), 'image/jpeg');
    expect(prepared).toMatchObject({ kind: 'image', width: 1200, height: MAX_EDGE });
  });

  it('turns a small photo upright too', async () => {
    const prepared = await prepareScan(await photo(1200, 800, 6), 'image/jpeg');
    expect(prepared).toMatchObject({ kind: 'image', width: 800, height: 1200 });
  });

  it('refuses something that isn’t an image', async () => {
    await expect(prepareScan(Buffer.from('not an image'), 'image/png')).rejects.toBeInstanceOf(UnreadableFile);
  });

  it('makes a HEIC photo a JPEG', async () => {
    const prepared = await prepareScan(heic('upright.heic'), 'image/heic');
    expect(prepared).toMatchObject({ kind: 'image', width: 120, height: 80 });
    const data = prepared.kind === 'image' ? prepared.parts[0].data : Buffer.alloc(0);
    expect((await sharp(data).metadata()).format).toBe('jpeg');
    expect(near(await pixel(data, 10, 40), [220, 30, 30])).toBe(true);
    expect(near(await pixel(data, 110, 40), [30, 30, 220])).toBe(true);
  });

  it('turns a HEIC photo upright by the rotation stored in it', async () => {
    const prepared = await prepareScan(heic('rotated.heic'), 'image/heic');
    expect(prepared).toMatchObject({ kind: 'image', width: 80, height: 120 });
  });

  it('refuses a HEIC that isn’t one', async () => {
    await expect(prepareScan(Buffer.from('not an image at all'), 'image/heic')).rejects.toBeInstanceOf(UnreadableFile);
  });

  it('sends a one-page PDF as it is', async () => {
    const bytes = await pdf(1);
    const prepared = await prepareScan(bytes, 'application/pdf');
    expect(prepared).toMatchObject({ kind: 'pdf', pages: 1 });
    expect(prepared.kind === 'pdf' && prepared.data).toBe(bytes);
  });

  it('reads an invoice of a few pages whole', async () => {
    const bytes = await pdf(3);
    const prepared = await prepareScan(bytes, 'application/pdf');
    expect(prepared).toMatchObject({ kind: 'pdf', pages: 3 });
    expect(prepared.kind === 'pdf' && prepared.data).toBe(bytes);
  });

  it('cuts a longer PDF to its first page', async () => {
    const prepared = await prepareScan(await pdf(MAX_PDF_PAGES + 1), 'application/pdf');
    expect(prepared).toMatchObject({ kind: 'pdf', pages: MAX_PDF_PAGES + 1 });
    expect(prepared.kind === 'pdf' && (await PDFDocument.load(prepared.data)).getPageCount()).toBe(1);
  });

  it('turns a photo the way an earlier reading found it needed', async () => {
    // A 1200×800 photo of a receipt lying on its side: turned 90° it's 800 wide, 1200 tall.
    const prepared = await prepareScan(await photo(1200, 800), 'image/jpeg', 90);
    expect(prepared).toMatchObject({ kind: 'image', width: 800, height: 1200 });
  });
});

describe('long strips', () => {
  it('sends a long thermal receipt as overlapping parts at full width, not shrunk to a sliver', async () => {
    // A gas station's receipt photographed sideways: 3139×512. Shrunk to 1600 long, its text would be half as tall.
    const prepared = await prepareScan(await photo(3139, 512), 'image/jpeg');
    if (prepared.kind !== 'image') throw new Error('not an image');
    expect(prepared).toMatchObject({ width: 3139, height: 512 });
    expect(prepared.parts.length).toBe(3);
    for (const part of prepared.parts) {
      expect(part.height).toBe(512);
      expect(part.width).toBeLessThanOrEqual(MAX_EDGE);
      expect((await sharp(part.data).metadata()).width).toBe(part.width);
    }
  });

  it('cuts along its length whichever way it lies', async () => {
    const prepared = await prepareScan(await photo(512, 3139), 'image/jpeg');
    expect(prepared.kind === 'image' && prepared.parts.map((p) => [p.width, p.height])).toEqual([
      [512, 1132],
      [512, 1132],
      [512, 1132],
    ]);
  });

  it('covers the whole strip, each part overlapping the next', () => {
    for (const long of [1601, 2603, 3139, 6000]) {
      const parts = stripParts(long);
      expect(parts[0][0]).toBe(0);
      expect(parts[parts.length - 1][0] + parts[parts.length - 1][1]).toBe(long);
      for (const [, size] of parts) expect(size).toBeLessThanOrEqual(MAX_EDGE);
      for (let i = 1; i < parts.length; i++) expect(parts[i][0]).toBeLessThan(parts[i - 1][0] + parts[i - 1][1]);
    }
    expect(stripParts(1200)).toEqual([[0, 1200]]);
  });

  it('sizes a photo to MAX_EDGE, a strip to STRIP_WIDTH across and MAX_PARTS parts along', () => {
    expect(scanScale(4000, 3000)).toBeCloseTo(MAX_EDGE / 4000);
    expect(scanScale(800, 600)).toBe(1);
    expect(scanScale(3139, 512)).toBe(1);
    expect(scanScale(1800, 6000)).toBeCloseTo(STRIP_WIDTH / 1800);
    // Very long: shrunk until it fits in MAX_PARTS parts.
    expect(stripParts(Math.round(20000 * scanScale(800, 20000))).length).toBeLessThanOrEqual(MAX_PARTS);
  });

  it('stores a strip whole, upright, at its legible size', async () => {
    const image = await storedImage(await photo(6000, 1800), 'image/jpeg');
    expect(image).toMatchObject({ mediaType: 'image/jpeg', width: 3000, height: STRIP_WIDTH });
    const small = await photo(1000, 700);
    expect((await storedImage(small, 'image/jpeg')).data).toBe(small);
  });
});

describe('scan types', () => {
  it('stores JPEG, PNG, WebP and PDF only, and reads HEIC photos off a disk', () => {
    expect(scanTypeOf('image/jpeg')).toBe('image/jpeg');
    expect(scanTypeOf('application/pdf; charset=binary')).toBe('application/pdf');
    expect(scanTypeOf('image/heic')).toBeNull();
    expect(scanTypeOfName('2026-03/Gas/IMG_0001.JPG')).toBe('image/jpeg');
    expect(scanTypeOfName('receipt.pdf')).toBe('application/pdf');
    expect(scanTypeOfName('IMG_4521.HEIC')).toBe('image/heic');
    expect(scanTypeOfName('IMG_4521.heif')).toBe('image/heic');
    expect(scanTypeOfName('notes.txt')).toBeNull();
  });
});
