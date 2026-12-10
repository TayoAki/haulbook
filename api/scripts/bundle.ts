// Builds the whole API (dependencies included) into one file: dist/server.js.
// It runs with plain `bun dist/server.js` and needs no node_modules.
export {};
const out = await Bun.build({ entrypoints: ['src/index.ts'], target: 'bun', minify: { whitespace: true, syntax: true, identifiers: false }, sourcemap: 'none' });
if (!out.success) {
  console.error(out.logs);
  process.exit(1);
}
const code = await out.outputs[0].text();
await Bun.write('dist/server.js', `// HaulBook API bundle, built ${new Date().toISOString()} from src/. Do not edit.\n${code}`);
console.log('dist/server.js', (code.length / 1024).toFixed(0), 'KB');
