// Copies the voice-activity detector's files (Silero model, audio worklet,
// ONNX runtime) to public/vad/, where useWhisperRecording loads them from.
// Runs before `dev` and `build`; the copies are not committed.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const vadDir = dirname(require.resolve('@ricky0123/vad-web/package.json'));
// Resolved from vad-web so it is the runtime version vad-web was built for.
// (onnxruntime-web doesn't export package.json: walk up from its entry file.)
let ortDir = dirname(createRequire(join(vadDir, 'package.json')).resolve('onnxruntime-web'));
while (!existsSync(join(ortDir, 'package.json'))) ortDir = dirname(ortDir);
const out = join(process.cwd(), 'public', 'vad');
mkdirSync(out, { recursive: true });

const files = [
  [join(vadDir, 'dist', 'silero_vad_v5.onnx')],
  [join(vadDir, 'dist', 'vad.worklet.bundle.min.js')],
  [join(ortDir, 'dist', 'ort-wasm-simd-threaded.mjs')],
  [join(ortDir, 'dist', 'ort-wasm-simd-threaded.wasm')],
];
for (const [src] of files) copyFileSync(src, join(out, src.split(/[\\/]/).pop()));
console.log(`copied ${files.length} voice detector files to public/vad/`);
