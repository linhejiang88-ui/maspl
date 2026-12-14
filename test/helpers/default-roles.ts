import { readFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { parseRolesConfig } from "../../src/config/roles.js";

const root = path.resolve(import.meta.dirname, "../..");

// 根 agentroles.yaml 现在是引用式编排（role: <name>），prompt 正文的唯一来源是 src/roles/<role>/prompt.md。
export const defaultRolesRaw = readFileSync(path.join(root, "agentroles.yaml"), "utf8");

// 同步 parseRolesConfig 调用点使用的内联展开版：把 role 引用换成 prompt 正文后重新序列化，
// 与 loadRolesConfig 的物化结果语义一致（字节级一致性由 test/roles-refs.test.ts 的 fixture 断言钉住）。
// 保留原有键序（backend 在角色块首行），既有 `.replace("critic:\n  backend: codex", ...)` 类用法不受影响。
function expandInline(): string {
  const doc = YAML.parse(defaultRolesRaw) as Record<string, Record<string, unknown>>;
  for (const name of ["supervisor", "builder", "critic", "judge"] as const) {
    const block = doc[name];
    if (typeof block?.role === "string") {
      block.prompt = readFileSync(path.join(root, "src", "roles", block.role, "prompt.md"), "utf8");
      delete block.role;
    }
  }
  return YAML.stringify(doc);
}

export const defaultRolesYaml = expandInline();

// 物化后的默认角色配置，供 prompt 内容断言直接使用。
export const resolvedDefaultRoles = parseRolesConfig(defaultRolesYaml);
