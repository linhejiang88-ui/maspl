import { readFileSync } from "node:fs";
import path from "node:path";

// 仓库根目录的 agentroles.yaml 是默认角色配置的唯一来源，测试直接读取它。
export const defaultRolesYaml = readFileSync(path.resolve(import.meta.dirname, "../../agentroles.yaml"), "utf8");
