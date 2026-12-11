import { createHash } from "node:crypto";
import { appendFile, readFile, readdir, rename, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionLog } from "../logging/session-log.js";
import { summarizeOutputForManifest } from "./prompts.js";
import type { Attempt, LedgerEntry, RunState } from "./state.js";

type Event =
  | { type: "output_committed"; entry: LedgerEntry }
  | { type: "dispatch_started"; attempt: Attempt }
  | { type: "attempt_finished" | "attempt_aborted"; attemptId: number; outcome: string }
  | { type: "step_closed" | "state_updated" };

type JournalRecord = Event & { state: Omit<RunState, "ledger"> };

export async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function writeAtomic(file: string, text: string): Promise<void> {
  const temp = `${file}.tmp`;
  await writeFile(temp, text, { encoding: "utf8", flush: true });
  await rename(temp, file);
}

export async function repairJournal(dir: string): Promise<void> {
  const file = path.join(dir, "run-state.jsonl");
  const text = await readOptional(file);
  if (text && !text.endsWith("\n")) {
    await truncate(file, Buffer.byteLength(text.slice(0, text.lastIndexOf("\n") + 1)));
  }
}

export function createRunStore(log: SessionLog, state: RunState, append = appendFile) {
  const snapshot = () => writeAtomic(path.join(log.dir, "run-state.json"), JSON.stringify({
    ...state, ledger: state.ledger.map(persistedEntry)
  }));
  return {
    state,
    async save(event: Event = { type: "state_updated" }, checkpoint = false): Promise<void> {
      if (state.exit && state.pending) throw new Error("Run cannot be both pending and exited.");
      state.revision += 1;
      const { ledger, ...metadata } = state;
      const record: JournalRecord = event.type === "output_committed"
        ? { ...event, entry: persistedEntry(event.entry), state: metadata }
        : { ...event, state: metadata };
      const persist = async (write: () => Promise<void>) => {
        try {
          await write();
        } catch (error) {
          await log.appendEvent("Run State Write Failed", { error: String(error) }).catch(() => {});
        }
      };
      await persist(() => append(path.join(log.dir, "run-state.jsonl"), JSON.stringify(record) + "\n", { flush: true }));
      if (checkpoint) await persist(snapshot);
    }
  };
}

export type RunStore = ReturnType<typeof createRunStore>;

function persistedEntry(entry: LedgerEntry): LedgerEntry {
  return entry.outputPath ? { ...entry, output: undefined } : entry;
}

export async function replayRunState(dir: string): Promise<RunState | undefined> {
  const snapshot = await readOptional(path.join(dir, "run-state.json"));
  const journal = await readOptional(path.join(dir, "run-state.jsonl"));
  const checkpoint = snapshot ? JSON.parse(snapshot) as RunState : undefined;
  let latest: Omit<RunState, "ledger"> | undefined = checkpoint;
  const entries = new Map(checkpoint?.ledger.map(entry => [entry.index, entry]));
  let invalid = false;
  for (const line of journal?.split("\n").slice(0, -1) ?? []) {
    try {
      const event = JSON.parse(line) as JournalRecord;
      if (!latest || event.state.revision > latest.revision) latest = event.state;
      if (event.type === "output_committed") {
        const previous = entries.get(event.entry.index);
        if (!previous) entries.set(event.entry.index, event.entry);
        else if (JSON.stringify(previous) !== JSON.stringify(event.entry)) invalid = true;
      }
    } catch {
      invalid = true;
    }
  }
  if (!latest) return undefined;
  const state = { ...latest, ledger: [...entries.values()].sort((a, b) => a.index - b.index) };
  const legacy = state as RunState & { recoveredIndexes?: number[] };
  if (typeof state.inconsistent === "boolean") {
    const wasInconsistent = state.inconsistent;
    state.inconsistent = undefined;
    if (wasInconsistent) markInconsistent(state, "legacy state").rebuilt = legacy.recoveredIndexes ?? [];
  }
  delete legacy.recoveredIndexes;
  const oldExit = state.exit as RunState["exit"] & { suspended?: RunState["pending"] };
  if (state.pending?.code === "attempt_aborted" || oldExit?.suspended?.code === "attempt_aborted") {
    state.abandonedAttempt ??= state.budget.calls.attempted;
    state.pending = undefined;
  }
  if (oldExit) delete oldExit.suspended;
  if (invalid) markInconsistent(state, "invalid or conflicting journal records");
  await reconcileWithOutputs(dir, state);
  return state;
}

function markInconsistent(state: RunState, reason: string): NonNullable<RunState["inconsistent"]> {
  return state.inconsistent ??= { detectedAt: new Date().toISOString(), reason, rebuilt: [] };
}

async function reconcileWithOutputs(dir: string, state: RunState): Promise<void> {
  const outputsDir = path.join(dir, "outputs");
  const files = await readdir(outputsDir).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const known = new Set(state.ledger.map(entry => entry.index));
  for (const file of files) {
    const index = Number(file.match(/^(\d+)-.+\.md$/)?.[1]);
    if (!index || known.has(index)) continue;
    const outputPath = path.join(outputsDir, file);
    try {
      const text = await readFile(outputPath, "utf8");
      const header = text.match(/^# \d+\. (.+)\n\n- kind: (.+)\n- status: (.+)\n(?:- state: (.+)\n)?\n## Task\n\n([\s\S]*?)\n\n## Output\n\n/);
      if (!header) throw new Error("Invalid output header");
      const metadata = header[4] ? JSON.parse(header[4]) : {};
      const output = text.slice(header[0].length, -1);
      const entry: LedgerEntry = {
        index, agent: header[1], kind: header[2] as LedgerEntry["kind"], status: header[3] as LedgerEntry["status"],
        task: header[5], output, outputPath, attemptId: 0, step: 0, summary: "", ...metadata
      };
      entry.summary = summarizeOutputForManifest(entry);
      state.ledger.push(entry);
      const { rebuilt } = markInconsistent(state, "missing ledger entries");
      if (!rebuilt.includes(index)) rebuilt.push(index);
      known.add(index);
    } catch {
      // A partial artifact cannot provide a ledger entry.
    }
    markInconsistent(state, "missing ledger entries");
  }
  state.ledger.sort((a, b) => a.index - b.index);
  state.inconsistent?.rebuilt.sort((a, b) => a - b);
}

export function outputDigest(output: string | undefined): string {
  return output === undefined ? "absent" : createHash("sha256").update(output).digest("hex");
}

export async function hydrateLedgerOutputs(state: RunState, dir: string, entries: LedgerEntry[]): Promise<void> {
  for (const entry of entries) {
    if (!entry.outputPath || entry.output !== undefined || entry.outputHash === "absent" || entry.bodyUnavailable) continue;
    try {
      const relative = path.relative(path.join(dir, "outputs"), entry.outputPath);
      if (relative !== path.basename(relative) || !relative) throw new Error("Invalid output path");
      const text = await readFile(entry.outputPath, "utf8");
      const delimiter = "\n\n## Task\n\n" + entry.task + "\n\n## Output\n\n";
      const start = text.indexOf(delimiter);
      if (start < 0 || !text.endsWith("\n")) throw new Error("Incomplete output");
      const output = text.slice(start + delimiter.length, -1);
      if (entry.outputHash && entry.outputHash !== outputDigest(output)) throw new Error("Output checksum mismatch");
      entry.output = output;
    } catch {
      entry.bodyUnavailable = true;
      markInconsistent(state, "unreadable output body");
    }
  }
}
