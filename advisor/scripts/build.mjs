// 线上构建（npm run build）：线上不用 tsx 跑源码，也不在启动时现场打包流程代码。
// 1. tsc 把 src/ 编译成 dist/*.js（tsconfig.build.json）。
// 2. 对 server 的引用（../../server/src/…）改指 ../../server/dist/…：用接口进程同一份编译结果，server 的依赖照旧从 server/node_modules 解析。
//    所以先要 server 装好依赖、prisma generate、npm run build（发布脚本的构建顺序就是这样）。
// 3. 检查 dist 里每个相对 import 都指向存在的文件，再真的 import 一遍 dist/worker.js（模块图能加载）。
// 4. 流程代码用 Temporal 的 bundleWorkflowCode 预打包成 dist/workflow-bundle.js（带上 OpenAIAgentsPlugin 的打包配置），
//    worker 从 dist 启动时只认这个文件，找不到就拒绝启动。dist/build-info.json 记打包结果的 sha256（发布时据此判断流程代码变没变）。
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const tmp = path.join(root, 'build');
const serverDist = path.resolve(root, '../server/dist');
const fail = (msg) => { console.error(`[advisor build] ${msg}`); process.exit(1); };

if (!existsSync(path.join(serverDist, 'db.js'))) fail('先构建 server（cd ../server && npm run build），advisor 的编译结果引用 server/dist');

rmSync(dist, { recursive: true, force: true });
rmSync(tmp, { recursive: true, force: true });
const tsc = spawnSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' });
if (tsc.status !== 0) fail('tsc 编译失败');
renameSync(path.join(tmp, 'tsc/advisor/src'), dist);
rmSync(tmp, { recursive: true, force: true });
// 流程代码只走预打包，不留一份能被 node 直接 import 的 workflows.js，免得有人绕过打包。
rmSync(path.join(dist, 'workflows.js'), { force: true });

const files = readdirSync(dist, { recursive: true }).map(String).filter((f) => f.endsWith('.js')).map((f) => path.join(dist, f));
const SPEC = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]+)\2/g;
for (const file of files) {
  const before = readFileSync(file, 'utf8');
  const after = before.replace(SPEC, (all, lead, q, spec) => `${lead}${q}${spec.replace(/^((?:\.\.\/)+)server\/src\//, '$1server/dist/')}${q}`);
  if (after !== before) writeFileSync(file, after);
  for (const m of after.matchAll(SPEC)) {
    const spec = m[3];
    if (spec.includes('/server/src/')) fail(`${path.relative(root, file)} 还引用 server 源码：${spec}`);
    if (!spec.endsWith('.js')) fail(`${path.relative(root, file)} 的 import 没写 .js 后缀，node 加载不了：${spec}`);
    const target = path.resolve(path.dirname(file), spec);
    if (!existsSync(target) || !statSync(target).isFile()) fail(`${path.relative(root, file)} 引用的文件不存在：${spec}`);
  }
}

const { bundleWorkflowCode } = await import('@temporalio/worker');
const worker = await import(pathToFileURL(path.join(dist, 'worker.js')).href);
const { code } = await bundleWorkflowCode({
  workflowsPath: path.join(root, 'src/workflows.ts'),
  plugins: [worker.advisorPlugin()],
  logger: { log() {}, trace() {}, debug() {}, info() {}, warn: (m) => console.warn(m), error: (m) => console.error(m) },
});
writeFileSync(path.join(dist, 'workflow-bundle.js'), code);
const info = { workflowBundleSha256: createHash('sha256').update(code).digest('hex'), files: files.length };
writeFileSync(path.join(dist, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`);
console.log(JSON.stringify({ advisor_build: 'ok', ...info }));
process.exit(0);
