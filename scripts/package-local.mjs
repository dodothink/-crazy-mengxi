// 打包：校验上游 → 打补丁 → 生成 dist/
import {assemble} from './assemble.mjs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const info=assemble(join(root,'dist'));
console.log(`已生成 dist/extension：上游 ${info.upstreamFiles} 个文件校验通过，排除 ${info.excluded.length} 个上游界面，打补丁 ${Object.keys(info.patched).length} 个。`);
