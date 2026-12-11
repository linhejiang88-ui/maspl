import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { readOptional, writeAtomic } from "./run-state.js";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

async function contenders(dir: string) {
  const names = await readdir(dir).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return Promise.all(names.filter(name => /^\d+\.owner$/.test(name)).map(async name => {
    const pid = Number(name.split(".")[0]);
    const file = path.join(dir, name);
    const value = isAlive(pid) ? await readOptional(file) : undefined;
    return { pid, ticket: value === undefined ? undefined : Number(value) };
  }));
}

export async function runOccupied(dir: string): Promise<boolean> {
  return (await contenders(path.join(dir, "owners"))).some(owner => owner.ticket !== undefined);
}

export async function acquireRun(dir: string): Promise<() => Promise<void>> {
  const owners = path.join(dir, "owners");
  const own = path.join(owners, `${process.pid}.owner`);
  const occupied = () => new Error(`Run ${path.basename(dir)} is occupied.`);
  await mkdir(owners, { recursive: true });
  try {
    await writeFile(own, "0", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw occupied();
    throw error;
  }
  const release = () => unlink(own);
  try {
    // A zero ticket means another process is choosing its place. Back out rather than race it.
    const ticket = Math.max(0, ...(await contenders(owners)).map(owner => owner.ticket ?? 0)) + 1;
    await writeAtomic(own, String(ticket));
    for (const other of await contenders(owners)) {
      if (other.pid === process.pid || other.ticket === undefined) continue;
      if (!other.ticket || other.ticket < ticket || other.ticket === ticket && other.pid < process.pid) {
        throw occupied();
      }
    }
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}
