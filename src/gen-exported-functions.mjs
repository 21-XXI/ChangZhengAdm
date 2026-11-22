// 生成 src/exported-functions.json：每个文件导出了哪些**函数**（按文件回填）。
// 用法：node src/gen-exported-functions.mjs
// 说明：逻辑全部委托给 src/plugins/core/tools/exports.ts 的 exportedFunctionMap，避免两处规则漂移。
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { exportedFunctionMap } from './plugins/core/tools/exports.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = here; // 扫描 src 自身
const outFile = join(here, 'exported-functions.json');

const map = exportedFunctionMap(root);

// 导出名排序，保证产物稳定（不随声明顺序抖动 diff）
const sorted = Object.fromEntries(
  Object.keys(map)
    .sort()
    .map((file) => [file, [...map[file]].sort()]),
);

writeFileSync(outFile, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');

const total = Object.values(sorted).reduce((sum, names) => sum + names.length, 0);
process.stdout.write(
  `已写入 ${outFile}：${Object.keys(sorted).length} 个文件，${total} 个导出函数\n`,
);
