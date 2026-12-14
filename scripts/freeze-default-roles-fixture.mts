// 重新生成默认配置的零变化 fixture（test/__fixtures__/default-roles.resolved.json）。
// 仅在有意修改角色 prompt 正文或默认编排后运行；MUST NOT 用它掩盖调度行为变化。
import { writeFileSync } from "node:fs";
import { loadRolesConfig } from "../src/config/roles.js";

const entry = new URL("../agentroles.yaml", import.meta.url);
const { roles } = await loadRolesConfig(entry.pathname);
writeFileSync(
  new URL("../test/__fixtures__/default-roles.resolved.json", import.meta.url),
  JSON.stringify(roles, null, 2) + "\n"
);
console.log("fixture regenerated from loadRolesConfig");
