import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function main() {
  const { AUTHORIZED_PACKAGE, CONFIRMED_PACKAGE, RELEASE_TAG, RELEASE_BRANCH, RELEASE_PUBLIC_KEY } = process.env;
  const [manifestText, lockText, versionText] = await Promise.all(
    ["package.json", "package-lock.json", "VERSION"].map(file => readFile(file, "utf8")),
  );
  const manifest = JSON.parse(manifestText);
  const lock = JSON.parse(lockText);
  assert(AUTHORIZED_PACKAGE, "Missing authorized package");
  assert.equal(manifest.name, AUTHORIZED_PACKAGE, "Manifest package differs from the authorized package");
  assert.equal(manifest.name, CONFIRMED_PACKAGE, "Manifest package differs from the confirmed package");
  assert.equal(RELEASE_TAG, "v" + manifest.version, "Release tag differs from the manifest version");
  assert.equal(versionText.replace(/\r?\n$/, ""), manifest.version, "VERSION differs from the manifest");
  for (const [location, record] of [["package-lock.json", lock], ["package-lock.json packages root", lock.packages?.[""]]]) {
    assert.equal(record?.name, manifest.name, location + " name differs from the manifest");
    assert.equal(record?.version, manifest.version, location + " version differs from the manifest");
  }
  assert(RELEASE_BRANCH, "Missing authorized release branch");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
  git("check-ref-format", "refs/heads/" + RELEASE_BRANCH);
  const tagRef = "refs/tags/" + RELEASE_TAG;
  git("check-ref-format", tagRef);
  assert.equal(git("rev-parse", "--verify", tagRef + "^{commit}"), git("rev-parse", "HEAD"), "Release tag differs from HEAD");
  git("merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/" + RELEASE_BRANCH);

  assert(RELEASE_PUBLIC_KEY, "Missing approved tag signer key");
  const home = await mkdtemp(path.join(os.tmpdir(), "repo-pattern-release-"));
  try {
    const env = { ...process.env, GNUPGHOME: home };
    execFileSync("gpg", ["--batch", "--import"], { env, input: RELEASE_PUBLIC_KEY, stdio: ["pipe", "ignore", "pipe"] });
    const name = execFileSync("git", ["verify-tag", "--format=%(tag)", tagRef], { env, encoding: "utf8" }).trimEnd();
    assert.equal(name, RELEASE_TAG, "Signed tag name differs from requested release tag");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
