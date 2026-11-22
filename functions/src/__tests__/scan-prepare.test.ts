/** @jest-environment node */
import { readFileSync } from 'fs';
import { join } from 'path';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { TextDecoder as NodeTextDecoder } from 'util';

import { MAX_EDGE, prepareScan, scanTypeOf, scanTypeOfName, UnreadableFile } from '../scan/prepare';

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
    expect(prepared).toMatchObject({ kind: 'image', mediaType: 'image/jpeg', width: 800, height: 1200 });
    expect(prepared.kind === 'image' && prepared.data).toBe(bytes);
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
    expect(prepared).toMatchObject({ kind: 'image', mediaType: 'image/jpeg', width: 120, height: 80 });
    const data = prepared.data as Buffer;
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
    expect(prepared.data).toBe(bytes);
  });

  it('cuts a longer PDF to its first page', async () => {
    const prepared = await prepareScan(await pdf(3), 'application/pdf');
    expect(prepared).toMatchObject({ kind: 'pdf', pages: 3 });
    expect((await PDFDocument.load(prepared.data)).getPageCount()).toBe(1);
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
