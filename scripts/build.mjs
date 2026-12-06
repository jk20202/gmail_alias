// 构建脚本: 把 server/index.ts 及其依赖(含 src/ 全部业务代码)打成单文件 ESM。
// 零运行时依赖,产物 dist/server.mjs 可直接 `node dist/server.mjs` 运行。
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
if (!existsSync(resolve(root, 'static/index.html'))) {
  console.error('build: 找不到 static/index.html,请在仓库根目录执行 npm run build');
  process.exit(1);
}

const result = await build({
  absWorkingDir: root,
  entryPoints: ['server/index.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: 'dist/server.mjs',
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
  // Node 内置模块一律外置(版本随服务器上的 Node 走,不打进产物)
  external: ['node:sqlite'],
  loader: { '.sql': 'text' },
});
if (result.errors.length) process.exit(1);
console.log('build: dist/server.mjs 已生成');
