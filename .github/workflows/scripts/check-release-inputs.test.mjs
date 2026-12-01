import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const preflight = fileURLToPath(new URL("./check-release-inputs.mjs", import.meta.url));
const name = "@fixture/release";
const version = "1.2.8";

test("publish preflight verifies signed release identity and package metadata", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "release-preflight-test-"));
  const work = path.join(root, "checkout");
  const keyring = path.join(root, "signing");
  await mkdir(work);
  await mkdir(keyring, { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: root, GNUPGHOME: keyring, TMPDIR: root,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, LC_ALL: "C" };
  const exec = (program, args) => execFileSync(program, args, { cwd: work, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const git = (...args) => exec("git", args).trimEnd();
  t.after(async () => {
    spawnSync("gpgconf", ["--kill", "gpg-agent"], { env });
    await rm(root, { recursive: true, force: true });
  });
  const signer = "Release Fixture <release@example.invalid>";
  exec("gpg", ["--batch", "--pinentry-mode", "loopback", "--passphrase", "", "--quick-generate-key", signer, "ed25519", "sign", "0"]);
  const publicKey = exec("gpg", ["--batch", "--armor", "--export", signer]);
  const manifest = { name, version };
  const makeLock = () => ({ ...manifest, lockfileVersion: 3, packages: { "": { ...manifest } } });
  const write = (file, data) => writeFile(path.join(work, file), typeof data === "string" ? data : JSON.stringify(data));
  await Promise.all([write("package.json", manifest), write("package-lock.json", makeLock()), write("VERSION", version + "\n")]);
  git("init", "-q", "-b", "develop", "--template=");
  git("config", "user.name", "Release Fixture");
  git("config", "user.email", "release@example.invalid");
  git("config", "user.signingKey", "release@example.invalid");
  git("add", ".");
  git("commit", "-qm", "Fixture");
  git("update-ref", "refs/remotes/origin/develop", "HEAD");
  const tag = "v" + version;
  const ref = "refs/tags/" + tag;
  git("tag", "-s", "-m", "Approved fixture tag", tag);
  const signed = git("rev-parse", ref);
  const check = (changes = {}) => spawnSync(process.execPath, [preflight], { cwd: work, encoding: "utf8",
    env: { ...env, AUTHORIZED_PACKAGE: name, CONFIRMED_PACKAGE: name, RELEASE_TAG: tag,
      RELEASE_BRANCH: "develop", RELEASE_PUBLIC_KEY: publicKey, ...changes } });
  function rejected(pattern, overrides) {
    const result = check(overrides);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, pattern);
  }

  await t.test("accepts the approved annotated tag with its own name", () => {
    const result = check();
    assert.equal(result.status, 0, result.stderr);
  });
  await t.test("requires the signed tag name even when the commit and signature verify", () => {
    git("tag", "-s", "-m", "Prior fixture tag", "review");
    git("update-ref", ref, git("rev-parse", "refs/tags/review"));
    try {
      assert.equal(git("verify-tag", "--format=%(tag)", ref), "review");
      rejected(/Signed tag name differs/);
    } finally { git("update-ref", ref, signed); }
  });
  await t.test("rejects a lightweight release tag on the same commit", () => {
    git("update-ref", ref, "HEAD");
    try { rejected(/verify-tag/); }
    finally { git("update-ref", ref, signed); }
  });
  for (const [location, select] of [["package-lock.json", lock => lock], ["package-lock.json packages root", lock => lock.packages[""]]]) {
    for (const field of ["name", "version"]) {
      await t.test("checks " + location + " " + field, async () => {
        const lock = makeLock();
        select(lock)[field] = "unexpected";
        await write("package-lock.json", lock);
        try { rejected(new RegExp(location + " " + field + " differs")); }
        finally { await write("package-lock.json", makeLock()); }
      });
    }
  }
  await t.test("requires VERSION to agree", async () => {
    await write("VERSION", "1.0.0\n");
    try { rejected(/VERSION differs/); }
    finally { await write("VERSION", version + "\n"); }
  });
  await t.test("requires package approval and an authorized branch containing HEAD", () => {
    rejected(/authorized package/, { AUTHORIZED_PACKAGE: "@fixture/other" });
    rejected(/confirmed package/, { CONFIRMED_PACKAGE: "@fixture/other" });
    rejected(/merge-base/, { RELEASE_BRANCH: "other" });
  });
});
