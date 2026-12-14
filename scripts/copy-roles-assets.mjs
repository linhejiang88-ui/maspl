// 把 src/roles/ 下的运行时数据文件（角色 prompt 与 preset）复制进 dist/roles/。
// tsc 只编译 src/**/*.ts，不会带 .md / .yaml；缺这一步会让构建后的默认配置解析失败。
import { cp, mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(root, "src", "roles");
const outDir = path.join(root, "dist", "roles");
const assetExtensions = new Set([".md", ".yaml", ".yml"]);

async function copyAssets(dir, relative = "") {
  let copied = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      copied += await copyAssets(path.join(dir, entry.name), rel);
    } else if (assetExtensions.has(path.extname(entry.name))) {
      const target = path.join(outDir, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await cp(path.join(dir, entry.name), target);
      copied += 1;
    }
  }
  return copied;
}

if (!(await stat(srcDir).catch(() => undefined))?.isDirectory()) {
  console.error(`roles assets source directory is missing: ${srcDir}`);
  process.exit(1);
}
const count = await copyAssets(srcDir);
console.log(`copied ${count} roles assets to ${path.relative(root, outDir)}`);
