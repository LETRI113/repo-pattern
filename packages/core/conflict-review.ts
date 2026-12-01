import { hash, type DesiredFile, type Ledger } from "./model.ts";
import type { FileState } from "./fs/index.ts";
import { planWorkspace, type Plan } from "./planner.ts";

export type Choice = "keep" | "backup";
export interface ConflictReview {
  path: string;
  reason: string;
  before: Buffer | null;
  after: Buffer | null;
}

export async function reviewConflicts(desired: DesiredFile[], ledger: Ledger, disk: Map<string, FileState | null>,
  initial: Plan, choose: (review: ConflictReview) => Promise<Choice>): Promise<Plan> {
  const conflicts = initial.steps.filter(step => step.action === "conflict");
  if (!conflicts.length) return initial;
  // Both candidate plans use the snapshot that the eventual transaction will revalidate.
  const replacement = planWorkspace(desired, ledger, disk, "backup");
  const choices = new Map<string, Choice>();
  for (const step of conflicts) {
    const current = disk.get(step.path)?.bytes ?? null;
    const write = replacement.writes.find(entry => entry.path === step.path);
    const proposed = write ? write.bytes === null ? null : Buffer.from(write.bytes) : current;
    const choice = await choose({path:step.path, reason:step.reason ?? "Workspace conflict", before:current, after:proposed});
    choices.set(step.path, choice);
  }
  const reviewed = planWorkspace(desired, ledger, disk, choices);
  for (const step of reviewed.steps) {
    if (choices.get(step.path) !== "keep") continue;
    const privateFiles = desired.find(file => file.path === step.path)?.ignoreLocalFiles;
    const changed = reviewed.writes.find(write => {
      if (write.bytes && privateFiles?.includes(write.path)) return true;
      const before = disk.get(step.path)?.bytes;
      // A kept configuration may still reference an artifact that this plan removes.
      if (write.bytes === null && before?.includes(write.path)) return true;
      if (!write.bytes || write.path.startsWith(".repo-pattern/state/")) return false;
      // A host configuration selects the npm tree via its digest-addressed runtime.
      const npmLock = /^\.repo-pattern\/npm\/([^/]+)\/package-lock\.json$/.exec(step.path);
      const reference = npmLock ? ".repo-pattern/runtime/mcp/" + npmLock[1] + "/" : step.path;
      return Buffer.from(write.bytes).includes(reference);
    });
    if (changed) {
      step.action = "conflict";
      step.reason = "Kept current file; dependent change remains pending at " + changed.path;
    }
  }
  return reviewed;
}

// Report changed line ranges without echoing user instructions, tokens or native settings.
export function describeDiff(before: Buffer | null, after: Buffer | null): string {
  const describe = (file: Buffer | null) => file === null ? "absent" : file.length + " bytes, SHA-256 " + hash(file);
  const headers = ["--- workspace  " + describe(before), "+++ proposed   " + describe(after)];
  if (before && after && before.equals(after)) return [...headers, "Identical contents."].join("\n");
  if (before?.includes(0) || after?.includes(0)) return [...headers, "Binary change."].join("\n");
  const lines = (file: Buffer | null) => file?.toString("latin1").match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const left = lines(before), right = lines(after);
  let start = 0, tail = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  while (tail < left.length - start && tail < right.length - start &&
    left[left.length - tail - 1] === right[right.length - tail - 1]) tail++;
  const range = (length: number) => {
    const count = length - start - tail;
    return (count ? start + 1 : start) + "," + count;
  };
  return [...headers, "@@ -" + range(left.length) + " +" + range(right.length) + " @@",
    "Changed span between matching lines. File contents are private."].join("\n");
}
