/**
 * Bundles the connector into lib/index.js (firebase.json runs this before a deploy). The app's own code it imports
 * (@/lib/…, from ../src) is bundled in, as Cloud Functions uploads only this folder; the packages in package.json
 * stay outside the bundle and are installed by Cloud Functions as usual.
 */
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const { dependencies } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const external = Object.keys(dependencies).flatMap((name) => [name, `${name}/*`]);

const result = await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: 'lib/index.js',
  sourcemap: true,
  external,
  tsconfig: 'tsconfig.json',
  metafile: true,
  logLevel: 'warning',
});

// Anything else from node_modules got bundled: list it, so a package the app's code pulls in is seen, not shipped unnoticed.
const bundled = [...new Set(Object.keys(result.metafile.inputs).filter((p) => p.includes('node_modules/')).map((p) => p.replace(/.*node_modules\/((?:@[^/]+\/)?[^/]+).*/, '$1')))];
console.log(`connector: lib/index.js built${bundled.length ? `; bundled from node_modules: ${bundled.join(', ')}` : ''}`);
