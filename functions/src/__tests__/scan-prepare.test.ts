/** @jest-environment node */
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';

import { MAX_EDGE, prepareScan, scanTypeOf, scanTypeOfName, UnreadableFile } from '../scan/prepare';

const photo = (width: number, height: number, orientation?: number) =>
  sharp({ create: { width, height, channels: 3, background: { r: 240, g: 240, b: 230 } } })
    .jpeg()
    .withMetadata(orientation ? { orientation } : {})
    .toBuffer();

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
  it('takes JPEG, PNG, WebP and PDF only', () => {
    expect(scanTypeOf('image/jpeg')).toBe('image/jpeg');
    expect(scanTypeOf('application/pdf; charset=binary')).toBe('application/pdf');
    expect(scanTypeOf('image/heic')).toBeNull();
    expect(scanTypeOfName('2026-03/Gas/IMG_0001.JPG')).toBe('image/jpeg');
    expect(scanTypeOfName('receipt.pdf')).toBe('application/pdf');
    expect(scanTypeOfName('notes.txt')).toBeNull();
  });
});
