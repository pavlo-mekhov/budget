import { readFileSync } from 'fs';
import { join } from 'path';

import {
  classifySharedFile,
  entryScriptOf,
  extensionOf,
  IMAGE_EXTENSIONS,
  isHeic,
  isNewDeploy,
  pickSharedFile,
  receiptTypeOf,
  SHARE_CACHE,
  SHARE_INBOX,
  SHELL_FILE,
  shellFilesOf,
  STATEMENT_EXTENSIONS,
} from '../pwa';

const publicDir = join(__dirname, '..', '..', '..', 'public');

describe('extensionOf', () => {
  it('reads the last extension, lower case', () => {
    expect(extensionOf('Statement.QFX')).toBe('qfx');
    expect(extensionOf('cibc.2026-09.csv')).toBe('csv');
    expect(extensionOf('/storage/Download/receipt.jpeg')).toBe('jpeg');
  });

  it('has none for a bare name or a dot file', () => {
    expect(extensionOf('statement')).toBe('');
    expect(extensionOf('.hidden')).toBe('');
    expect(extensionOf('')).toBe('');
  });
});

describe('classifySharedFile', () => {
  it('knows statements by extension, whatever the phone calls them', () => {
    expect(classifySharedFile({ name: 'cibc.csv', type: 'text/comma-separated-values' })).toBe('statement');
    expect(classifySharedFile({ name: 'cibc.csv', type: 'application/vnd.ms-excel' })).toBe('statement');
    expect(classifySharedFile({ name: 'chequing.ofx', type: 'application/octet-stream' })).toBe('statement');
    expect(classifySharedFile({ name: 'visa.QFX', type: '' })).toBe('statement');
    expect(classifySharedFile({ name: 'books.qbo', type: 'application/vnd.intu.qbo' })).toBe('statement');
  });

  it('knows images and PDFs', () => {
    expect(classifySharedFile({ name: 'IMG_0042.HEIC', type: 'image/heic' })).toBe('image');
    expect(classifySharedFile({ name: 'receipt.jpg', type: 'image/jpeg' })).toBe('image');
    expect(classifySharedFile({ name: 'neo-september.pdf', type: 'application/pdf' })).toBe('pdf');
    // A PDF is a PDF even when mislabelled: the user says whether it's a statement or a receipt.
    expect(classifySharedFile({ name: 'scan.pdf', type: 'application/octet-stream' })).toBe('pdf');
  });

  it('falls back to the MIME type when there is no extension', () => {
    expect(classifySharedFile({ name: 'shared', type: 'image/png' })).toBe('image');
    expect(classifySharedFile({ name: 'shared', type: 'application/pdf' })).toBe('pdf');
    expect(classifySharedFile({ name: 'shared', type: 'text/csv; charset=utf-8' })).toBe('statement');
    expect(classifySharedFile({ name: 'shared', type: 'application/x-ofx' })).toBe('statement');
    expect(classifySharedFile({ name: '', type: 'text/plain' })).toBe('unsupported');
    expect(classifySharedFile({ name: 'shared', type: 'application/octet-stream' })).toBe('unsupported');
  });

  it('turns down extensions it can’t import, even with a familiar type', () => {
    // Real Excel workbooks share the type Windows gives CSV files.
    expect(classifySharedFile({ name: 'budget.xls', type: 'application/vnd.ms-excel' })).toBe('unsupported');
    expect(classifySharedFile({ name: 'budget.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })).toBe('unsupported');
    expect(classifySharedFile({ name: 'notes.txt', type: 'text/plain' })).toBe('unsupported');
    expect(classifySharedFile({ name: 'clip.mp4', type: 'video/mp4' })).toBe('unsupported');
  });
});

describe('isHeic', () => {
  const head = (brand: string) => new Uint8Array([0, 0, 0, 0x1c, ...Buffer.from('ftyp' + brand)]);
  it('knows an iPhone photo by its brand, whatever it is named', () => {
    // The first bytes of functions/src/__tests__/fixtures/upright.heic.
    expect(isHeic(new Uint8Array(readFileSync(join(__dirname, '../../../functions/src/__tests__/fixtures/upright.heic')).subarray(0, 12)))).toBe(true);
    expect(isHeic(head('heic'))).toBe(true);
    expect(isHeic(head('mif1'))).toBe(true);
  });

  it('isn’t fooled by other files', () => {
    expect(isHeic(head('avif'))).toBe(false);
    expect(isHeic(head('mp42'))).toBe(false);
    expect(isHeic(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]))).toBe(false);
    expect(isHeic(new Uint8Array(4))).toBe(false);
  });
});

describe('receiptTypeOf', () => {
  it('gives a mislabelled PDF or photo a type the receipt reader takes', () => {
    expect(receiptTypeOf({ name: 'scan.pdf', type: 'application/octet-stream' })).toBe('application/pdf');
    expect(receiptTypeOf({ name: 'shared', type: 'application/pdf' })).toBe('application/pdf');
    expect(receiptTypeOf({ name: 'receipt.JPG', type: 'application/octet-stream' })).toBe('image/jpeg');
    expect(receiptTypeOf({ name: 'receipt.jpeg', type: '' })).toBe('image/jpeg');
    expect(receiptTypeOf({ name: 'receipt.png', type: 'application/octet-stream' })).toBe('image/png');
    expect(receiptTypeOf({ name: 'receipt.webp', type: 'image/webp' })).toBe('image/webp');
    expect(receiptTypeOf({ name: 'IMG_4521.HEIC', type: '' })).toBe('image/heic');
  });

  it('keeps other images as images, so they’re converted to JPEG', () => {
    expect(receiptTypeOf({ name: 'IMG_0042.HEIC', type: 'image/heic' })).toBe('image/heic');
    expect(receiptTypeOf({ name: 'IMG_0042.heif', type: 'application/octet-stream' })).toBe('image/heif');
    expect(receiptTypeOf({ name: 'shared', type: 'image/avif' })).toBe('image/avif');
  });

  it('has none for anything that isn’t an image or PDF', () => {
    expect(receiptTypeOf({ name: 'cibc.csv', type: 'text/csv' })).toBeNull();
    expect(receiptTypeOf({ name: 'notes.txt', type: 'image/png' })).toBeNull();
    expect(receiptTypeOf({ name: 'shared', type: 'application/octet-stream' })).toBeNull();
  });
});

describe('pickSharedFile', () => {
  it('opens the first usable file and counts the rest', () => {
    const files = [
      { name: 'notes.txt', type: 'text/plain' },
      { name: 'cibc.csv', type: 'text/csv' },
      { name: 'receipt.jpg', type: 'image/jpeg' },
      { name: 'budget.xlsx', type: '' },
    ];
    expect(pickSharedFile(files)).toEqual({ file: files[1], kind: 'statement', extra: 1, unsupported: ['notes.txt', 'budget.xlsx'] });
  });

  it('has nothing to open when no file is usable', () => {
    expect(pickSharedFile([{ name: '', type: 'video/mp4' }])).toEqual({ file: null, kind: 'unsupported', extra: 0, unsupported: ['A file'] });
    expect(pickSharedFile([])).toEqual({ file: null, kind: 'unsupported', extra: 0, unsupported: [] });
  });
});

describe('deploy check', () => {
  const html = (hash: string) =>
    `<script src="/_expo/static/js/web/__expo-metro-runtime-9f1a.js" defer></script><script src="/_expo/static/js/web/entry-${hash}.js" defer></script>`;

  it('finds the entry script', () => {
    expect(entryScriptOf(html('ac36776f'))).toBe('/_expo/static/js/web/entry-ac36776f.js');
    expect(entryScriptOf('<script src="https://budget.web.app/_expo/static/js/web/entry-00ff.js"></script>')).toBe('/_expo/static/js/web/entry-00ff.js');
    expect(entryScriptOf('<html>offline</html>')).toBeNull();
  });

  it('sees a new deploy only when both builds are known and differ', () => {
    expect(isNewDeploy('/_expo/static/js/web/entry-ac36776f.js', html('ac36776f'))).toBe(false);
    expect(isNewDeploy('/_expo/static/js/web/entry-ac36776f.js', html('b0b0b0b0'))).toBe(true);
    // The dev server, or an error page from a captive portal: say nothing.
    expect(isNewDeploy(null, html('b0b0b0b0'))).toBe(false);
    expect(isNewDeploy('/_expo/static/js/web/entry-ac36776f.js', '<html>Sign in to Wi-Fi</html>')).toBe(false);
  });
});

describe('shellFilesOf', () => {
  const origin = 'https://budget.web.app';
  // As `expo export --platform web` writes it.
  const exported =
    '<link rel="icon" href="/favicon.ico"/><link rel="manifest" href="/manifest.webmanifest" />' +
    '<link rel="preload" href="/_expo/static/css/global-f946.css" as="style">\n<link rel="stylesheet" href="/_expo/static/css/global-f946.css"></head>' +
    '<body><div id="root"></div><script src="/_expo/static/js/web/__expo-metro-runtime-9f1a.js" defer></script>' +
    '<script src="/_expo/static/js/web/__common-0e60.js" defer></script><script src="/_expo/static/js/web/entry-9261.js" defer></script></body>';

  it('lists every build file the page loads, once each', () => {
    expect(shellFilesOf(exported, origin)).toEqual([
      '/_expo/static/css/global-f946.css',
      '/_expo/static/js/web/__expo-metro-runtime-9f1a.js',
      '/_expo/static/js/web/__common-0e60.js',
      '/_expo/static/js/web/entry-9261.js',
    ]);
  });

  it('keeps same-origin files only', () => {
    expect(shellFilesOf('<script src="https://budget.web.app/_expo/static/js/web/entry-00ff.js"></script>', origin)).toEqual(['/_expo/static/js/web/entry-00ff.js']);
    expect(shellFilesOf('<script src="https://cdn.example.com/_expo/static/js/web/entry-00ff.js"></script>', origin)).toEqual([]);
    expect(shellFilesOf('<script src="/vendor/_expo/static/x.js"></script>', origin)).toEqual([]);
  });

  it('finds nothing in a page that is not the app', () => {
    expect(shellFilesOf('<html>Sign in to Wi-Fi</html>', origin)).toEqual([]);
  });
});

describe('public/ files', () => {
  const manifest = JSON.parse(readFileSync(join(publicDir, 'manifest.webmanifest'), 'utf8'));
  const sw = readFileSync(join(publicDir, 'sw.js'), 'utf8');

  it('the service worker keeps shared files where the app looks for them', () => {
    expect(sw).toContain(`const SHARE_CACHE = '${SHARE_CACHE}';`);
    expect(sw).toContain(`const SHARE_INBOX = '${SHARE_INBOX}';`);
    expect(manifest.share_target.action).toBe('/share');
    expect(sw).toContain("url.pathname === '/share'");
  });

  it('the service worker leaves the paths Hosting sends to a function to the network', () => {
    // A browser opens the connector's /oauth/authorize: answered with the app's index.html, it would never reach it.
    const serverPaths: string[] = JSON.parse(/const SERVER_PATHS = (\[[^\]]*\]);/.exec(sw)![1].replace(/'/g, '"'));
    const firebase = JSON.parse(readFileSync(join(publicDir, '..', 'firebase.json'), 'utf8'));
    const toFunctions: string[] = firebase.hosting.rewrites.filter((r: { function?: unknown }) => r.function).map((r: { source: string }) => r.source);
    expect(toFunctions).toContain('/oauth/**');
    for (const source of toFunctions) expect(serverPaths.some((p) => source.replace(/\*\*$/, '').startsWith(p))).toBe(true);
    expect(sw).toContain('SERVER_PATHS.some((p) => url.pathname.startsWith(p))');
  });

  it('the service worker finds the build files a page loads the way the app does', () => {
    expect(sw).toContain(`const SHELL_FILE = /${SHELL_FILE.source}/g;`);
  });

  it('the share target accepts every kind of file the app can use', () => {
    const files = manifest.share_target.params.files;
    expect(manifest.share_target).toMatchObject({ method: 'POST', enctype: 'multipart/form-data' });
    expect(files).toHaveLength(1);
    expect(sw).toContain(`form.getAll('${files[0].name}')`);
    const accept: string[] = files[0].accept;
    for (const ext of [...STATEMENT_EXTENSIONS, 'pdf']) expect(accept).toContain(`.${ext}`);
    for (const ext of IMAGE_EXTENSIONS.filter((e) => e !== 'gif')) expect(accept).toContain(`.${ext}`);
    expect(accept).toEqual(expect.arrayContaining(['image/*', 'application/pdf', 'text/csv']));
  });

  it('has an installable manifest', () => {
    expect(manifest).toMatchObject({ start_url: '/', display: 'standalone' });
    const sizes = manifest.icons.map((i: { sizes: string; purpose: string }) => `${i.sizes} ${i.purpose}`);
    expect(sizes).toEqual(expect.arrayContaining(['192x192 any', '512x512 any', '512x512 maskable']));
  });

  it('has each icon at the size it says, and a maskable one of its own', () => {
    const icons: { src: string; sizes: string; purpose: string }[] = [
      ...manifest.icons,
      { src: '/icons/apple-touch-icon.png', sizes: '180x180', purpose: 'apple-touch-icon' },
    ];
    for (const icon of icons) {
      const png = readFileSync(join(publicDir, icon.src));
      // A PNG's width and height are big-endian at bytes 16 and 20 of its IHDR chunk.
      expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`).toBe(icon.sizes);
    }
    // A maskable icon is cropped to a circle or squircle, so it can't be the rounded "any" one.
    const src = (purpose: string) => manifest.icons.find((i: { sizes: string; purpose: string }) => i.sizes === '512x512' && i.purpose === purpose).src;
    expect(src('maskable')).not.toBe(src('any'));
    expect(readFileSync(join(publicDir, 'index.html'), 'utf8')).toContain('/icons/apple-touch-icon.png');
  });
});
