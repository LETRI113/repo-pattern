import { spawnSync } from "node:child_process";
import path from "node:path";
import { applyEccRules as applyRules } from "../../src/ecc/rules.mjs";
import { provisionProject as provision } from "../../src/setup/provision.mjs";

export function fixtureRevision(target) {
  const cache = path.join(target, ".repo-pattern", "cache", "ECC");
  const result = spawnSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: cache, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

// Fixture repositories have local commits. Supply their pin through the same
// programmatic boundary as the release pin, leaving Git and blob checks active.
export function applyFixtureRules(options) {
  return applyRules({ ...options, eccRevision: fixtureRevision(options.target) });
}

export function provisionFixture(options) {
  return provision({ ...options, testHooks: { ...options.testHooks, eccRevision: fixtureRevision(options.target) } });
}
