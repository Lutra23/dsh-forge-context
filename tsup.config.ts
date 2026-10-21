import { defineConfig } from 'tsup';

// Bundle to one self-contained dist/index.js. The @deepseek-ai/* seam packages
// stay EXTERNAL — the hosting DSH deployment provides them from app.asar, and
// bundling a private copy would fork the very event/format semantics CC00 just
// measured. Unlike the upstream plugin there is no inlined kernel here: this
// plugin owns policy and durability, and deliberately does NOT re-implement the
// upstream compression algorithm (see docs/upstream-provenance.md §5).
//
// dts is false because tsconfig.json emits declarations itself (`tsc
// --emitDeclarationOnly` runs after tsup in the build script).
export default defineConfig({
  // Two entries: the plugin itself, plus a standalone build of the pure pairing
  // fold. The second exists so tests can import the BUILT artifact directly —
  // dist/index.js pulls @deepseek-ai/* peers that only the host provides, so a
  // repo-local test cannot load it. Both come from the same source file, so the
  // tested code and the shipped code cannot drift.
  entry: ['src/index.ts', 'src/compaction/tool-pairing-local.ts', 'src/compaction/mechanical-draft.ts', 'src/state/protection.ts', 'src/summary.ts', 'src/history/users.ts'],
  format: ['esm'],
  target: 'node20',
  dts: false,
  sourcemap: true,
  clean: true,
  // splitting must stay off: with it on, the two entries share a chunk and no
  // named dist/tool-pairing-local.js is emitted (measured 2026-10-20 — only
  // index.js + chunk-HZOUCSSO.js appeared, so the test could not import it).
  splitting: false,
  external: [/^@deepseek-ai\//],
});
