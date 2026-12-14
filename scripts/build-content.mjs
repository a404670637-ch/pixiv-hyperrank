// 单独构建 content scripts：MV3 的 content_scripts 必须是经典脚本（IIFE），不能带 ESM 语法。
import { build } from 'esbuild';

const entries = [
  { in: 'src/content/content.ts', out: 'dist/content.js' },
  { in: 'src/content/oauth-fallback.ts', out: 'dist/oauth-fallback.js' },
];

for (const e of entries) {
  await build({
    entryPoints: [e.in],
    bundle: true,
    format: 'iife',
    target: ['chrome114'],
    platform: 'browser',
    outfile: e.out,
    legalComments: 'none',
    logLevel: 'info',
  });
}
