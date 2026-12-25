// 产出可 file:// 直接双击打开的自包含单文件 HTML（JS / CSS / 内联数据全部打进一个文件）。
import { readFile, writeFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, loadConfigFromFile } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist-single');

const loaded = await loadConfigFromFile(
  { command: 'build', mode: 'production' },
  path.join(root, 'vite.config.ts'),
  root,
);
const projectConfig = loaded?.config ?? {};

// 复用项目原有 vite.config.ts（别名、插件等），只覆盖与单文件冲突的构建选项：
// - codeSplitting: false 关闭分包与动态 import 拆分（paw-bayes 的 3D 场景动态导入会内联进同一 chunk）
// - cssCodeSplit: false + assetsInlineLimit 极大，避免外部资源文件
await build({
  ...projectConfig,
  root,
  configFile: false,
  base: './',
  plugins: (projectConfig.plugins ?? []).filter(
    (plugin) => plugin && plugin.name !== 'preload-campus',
  ),
  build: {
    ...projectConfig.build,
    outDir,
    emptyOutDir: true,
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000,
    modulePreload: false,
    rolldownOptions: {
      ...(projectConfig.build?.rolldownOptions ?? {}),
      output: {
        ...(projectConfig.build?.rolldownOptions?.output ?? {}),
        codeSplitting: false,
      },
    },
  },
});

const htmlPath = path.join(outDir, 'index.html');
let html = await readFile(htmlPath, 'utf8');

const resolveAsset = (url) => path.join(outDir, url.replace(/^\.?\//, ''));

// 1) 样式表 -> <style>
for (const [tag, href] of [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/g)].map((m) => [
  m[0],
  m[0].match(/href="([^"]+)"/)?.[1] ?? '',
])) {
  if (!href) continue;
  const css = await readFile(resolveAsset(href), 'utf8');
  html = html.replace(tag, () => `<style>\n${css.replace(/<\/style/gi, '<\\/style')}\n</style>`);
}

// 2) 入口脚本 -> 内联 <script type="module">
for (const [tag, src] of [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*><\/script>/g)].map(
  (m) => [m[0], m[1]],
)) {
  const js = await readFile(resolveAsset(src), 'utf8');
  html = html.replace(
    tag,
    () => `<script type="module">\n${js.replace(/<\/script/gi, '<\\/script')}\n</script>`,
  );
}

// 3) 移除 modulepreload 外链
html = html.replace(/[ \t]*<link\b[^>]*rel="modulepreload"[^>]*>\s*/g, '');

const leftovers = html.match(/<(?:script|link)\b[^>]*(?:src|href)="(?!data:)[^"]+"/g);
if (leftovers) {
  throw new Error(`单文件 HTML 仍含外部资源引用: ${leftovers.join(' | ')}`);
}

await writeFile(htmlPath, html, 'utf8');

// 4) 删除其余产物，dist-single 只保留 index.html
for (const entry of await readdir(outDir, { withFileTypes: true })) {
  if (entry.name === 'index.html') continue;
  await rm(path.join(outDir, entry.name), { recursive: true, force: true });
}

const size = Buffer.byteLength(html, 'utf8');
console.log(`[build:single] ${htmlPath} (${(size / 1024).toFixed(1)} KB)`);
