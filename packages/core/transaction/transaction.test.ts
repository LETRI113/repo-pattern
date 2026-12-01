import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { checkRelative, sha256 } from "../fs/index.ts";
import { applyTransaction, pendingTransactions, recoverTransaction, TransactionRecoveryError, TransactionConflict } from "./index.ts";
import type { Write } from "./index.ts";

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "repo-pattern-transaction-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "prior"), "v1", { mode: 0o640 });
  return root;
}
const bytes = (s: string) => Buffer.from(s);
const writes: Write[] = [
  { path: "prior", before: sha256(bytes("v1")), bytes: bytes("v2") },
  { path: "nested/one/new", before: null, bytes: bytes("created") },
  { path: ".repo-pattern/state/ledger.json", before: null, bytes: bytes("{}") },
];
const read = (r: string, f: string) => fs.readFile(path.join(r, f), "utf8");
const engine = new URL("./index.ts", import.meta.url).href;
const childArgv = process.execArgv.filter(flag => !flag.startsWith("--test"));

function crash(root: string, point: string, index = -1, recover = false) {
  const script = `import { applyTransaction, recoverTransaction } from ${JSON.stringify(engine)};
  const options = { onStep(step, i) { if (step === ${JSON.stringify(point)} && i === ${index}) process.exit(79); } };
  const writes = ${JSON.stringify(writes.map(w => ({ ...w, bytes: w.bytes && [...w.bytes] })))};
  const root = ${JSON.stringify(root)};
  if (${recover}) await recoverTransaction(root, options);
  else await applyTransaction(root, writes.map(w=>({...w, bytes:w.bytes && Uint8Array.from(w.bytes)})), options);`;
  const result = spawnSync(process.execPath, [...childArgv, "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(result.status, 79, result.stderr);
}

test("update/create/ledger/deletion and stale-plan conflicts", async t => {
  const root = await fixture(t);
  await applyTransaction(root, writes);
  assert.equal(await read(root, "prior"), "v2");
  assert.equal(await read(root, "nested/one/new"), "created");
  assert.equal(await read(root, ".repo-pattern/state/ledger.json"), "{}");
  if (process.platform !== "win32") assert.equal((await fs.stat(path.join(root, "prior"))).mode & 0o777, 0o640);
  await assert.rejects(applyTransaction(root, writes), TransactionConflict);
  await applyTransaction(root, [{ path: "prior", before: sha256(bytes("v2")), bytes: null }]);
  await assert.rejects(read(root, "prior"), { code: "ENOENT" });
});

test("an input conflict before journaling removes only freshly created transaction infrastructure", async t => {
  for (const existing of [false, true]) {
    const root = await fixture(t);
    const state = path.join(root, ".repo-pattern/state");
    if (existing) await fs.mkdir(state, {recursive: true});
    await assert.rejects(applyTransaction(root, writes, {inputs: new Map([["prior", null]])}), /Plan input changed/);
    assert.deepEqual(await recoverTransaction(root), []);
    if (existing) assert.deepEqual(await fs.readdir(state), []);
    else assert.deepEqual(await fs.readdir(root), ["prior"]);
  }
});

test("a failed undo reports both errors and retains the journal for a retry", async t => {
  const root = await fixture(t);
  const failed = new Error("promotion interrupted");
  await assert.rejects(applyTransaction(root, writes, {onStep(point, index) {
    if (point === "done" && index === 0) throw failed;
    if (point === "undo") throw new Error("restore interrupted");
  }}), error => {
    assert(error instanceof TransactionRecoveryError && error instanceof AggregateError);
    assert.equal(error.cause, failed);
    assert.equal(error.errors[0], failed);
    assert.match(error.message, /promotion interrupted.*backups retained.*restore interrupted/s);
    return true;
  });
  const [id] = await pendingTransactions(root);
  assert.equal(await read(root, `.repo-pattern/state/txn/${id}/taken-0`), "v1");
  assert.deepEqual(await recoverTransaction(root), [id]);
  assert.equal(await read(root, "prior"), "v1");
  assert.deepEqual(await fs.readdir(root), ["prior"]);
});

test("crash at each durable boundary restores all files, directories and original modes", async t => {
  const cases: [string, number][] = [["prepared", -1], ["captured", 0]];
  for (const point of ["intent", "parents", "promoted", "done"]) {
    for (const i of writes.keys()) cases.push([point, i]);
  }
  for (const [point, i] of cases) {
    const root = await fixture(t);
    crash(root, point, i);
    assert.equal((await pendingTransactions(root)).length, 1);
    await assert.rejects(applyTransaction(root, []), /recover first/);
    await recoverTransaction(root);
    assert.deepEqual(await fs.readdir(root), ["prior"], `${point} ${i}`);
    assert.equal(await read(root, "prior"), "v1");
    if (process.platform !== "win32") assert.equal((await fs.stat(path.join(root, "prior"))).mode & 0o777, 0o640);
    assert.deepEqual(await recoverTransaction(root), []);
  }
});

test("a second recovery resumes interrupted rollback; committed data survives cleanup", async t => {
  for (const point of ["undo", "restored"]) {
    const root = await fixture(t);
    crash(root, "done", 2);
    crash(root, point, 1, true);
    await recoverTransaction(root);
    assert.deepEqual(await fs.readdir(root), ["prior"]);
    assert.equal(await read(root, "prior"), "v1");
  }
  const root = await fixture(t);
  crash(root, "committed");
  await recoverTransaction(root);
  assert.equal(await read(root, "prior"), "v2");
  assert.equal(await read(root, ".repo-pattern/state/ledger.json"), "{}");
});

test("a user change during interruption is preserved together with the backup", async t => {
  const root = await fixture(t);
  crash(root, "done", 1);
  await fs.writeFile(path.join(root, "prior"), "user edit");
  await assert.rejects(recoverTransaction(root), /backups retained.*User edit/s);
  assert.equal(await read(root, "prior"), "user edit");
  const [id] = await pendingTransactions(root);
  assert.equal(await read(root, `.repo-pattern/state/txn/${id}/before-0`), "v1");
  await assert.rejects(read(root, "nested/one/new"), { code: "ENOENT" });
});

test("a late edit through an open preimage survives promotion and rolls back the ledger", async t => {
  const root = await fixture(t);
  const handle = await fs.open(path.join(root, "prior"), "r+");
  try {
    await assert.rejects(applyTransaction(root, writes, { async onStep(point, index) {
      if (point === "done" && index === writes.length - 1) await handle.writeFile("user edit");
    } }), TransactionConflict);
  } finally { await handle.close(); }
  assert.equal(await read(root, "prior"), "user edit");
  assert.deepEqual(await fs.readdir(root), ["prior"]);
});

test("a user replacement with the same postimage remains independently owned", async t => {
  const root = await fixture(t);
  const original = path.join(root, "prior");
  await assert.rejects(applyTransaction(root, writes, { async onStep(point, index) {
    if (point !== "done" || index !== writes.length - 1) return;
    const userFile = path.join(root, "user-file");
    await fs.copyFile(original, userFile);
    await fs.rename(userFile, original);
  } }), /backups retained.*User file retained/s);
  assert.equal(await read(root, "prior"), "v2");
  const [id] = await pendingTransactions(root);
  assert.equal(await read(root, `.repo-pattern/state/txn/${id}/taken-0`), "v1");
  await assert.rejects(read(root, ".repo-pattern/state/ledger.json"), { code: "ENOENT" });
});

test("another live writer cannot apply or recover during a transaction", async t => {
  const root = await fixture(t);
  await applyTransaction(root, writes, { async onStep(point) {
    if (point !== "prepared") return;
    await assert.rejects(applyTransaction(root, writes), /Another writer/);
    await assert.rejects(recoverTransaction(root), /Another writer/);
  } });
});

test("invalid paths, untrusted symlinks and reserved metadata are rejected before promotion", async t => {
  const root = await fixture(t);
  for (const rel of ["../out", ".git/config", "foo\\bar", "/a", "nul", ".repo-pattern/state/txn/x", "C:/"]) {
    await assert.rejects(applyTransaction(root, [{ path: rel, bytes: bytes("x"), before: null }]));
  }
  assert.throws(() => checkRelative("a/../b"));
  const outside = await fixture(t);
  await fs.symlink(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(applyTransaction(root, [{ path: "link/prior", before: sha256(bytes("v1")), bytes: null }]), /real directory/);
  assert.equal(await read(outside, "prior"), "v1");
  await applyTransaction(root, [{ path: "plain/ok", before: null, bytes: bytes("ok") }]);
  assert.equal(await read(root, "plain/ok"), "ok");
});

test("a permission change during directory staging supersedes the planned file mode", async t => {
  if (process.platform === "win32") return t.skip("POSIX permission bits");
  const root = await fixture(t);
  const file = path.join(root, "prior");
  await fs.chmod(file, 0o644);
  const expected = {hash: writes[0]!.before!, mode: 0o644};
  await assert.rejects(applyTransaction(root, [{...writes[0]!, mode: 0o644}], {
    inputs: new Map([["prior", expected]]),
    directories: [{path: "runtime", async stage() { await fs.chmod(file, 0o600); }}],
  }), TransactionConflict);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal(await read(root, "prior"), "v1");
  assert.deepEqual(await fs.readdir(root), ["prior"]);
});

test("rollback only prunes empty parents created by this transaction", async t => {
  for (const replacement of [false, true]) {
    const root = await fixture(t);
    const nested = path.join(root, "nested");
    await assert.rejects(applyTransaction(root, [writes[1]!], {async onStep(point) {
      if (!replacement && point === "intent") await fs.mkdir(nested);
      if (point === "parents") {
        if (replacement) {
          await fs.rename(nested, path.join(root, "moved"));
          await fs.mkdir(nested);
        }
        throw new Error("interrupted");
      }
    }}), /interrupted/);
    assert.deepEqual(await fs.readdir(nested), []);
  }
});

test("rollback preserves parents without a durable identity, including journals from earlier versions", async t => {
  const interrupted = await fixture(t);
  crash(interrupted, "parent-created", 1);
  await recoverTransaction(interrupted);
  assert.deepEqual(await fs.readdir(path.join(interrupted, "nested")), []);
  assert.equal(await read(interrupted, "prior"), "v1");

  const root = await fixture(t);
  crash(root, "intent", 1);
  const [id] = await pendingTransactions(root);
  const journal = path.join(root, ".repo-pattern/state/txn", id!, "journal.jsonl");
  const records = (await fs.readFile(journal, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  const {entries} = records[0];
  records[0] = {version: 1, entries, dirs: ["nested", "nested/one"], infrastructure: []};
  await fs.writeFile(journal, records.map(entry => JSON.stringify(entry) + "\n").join(""));
  await fs.mkdir(path.join(root, "nested"));
  await recoverTransaction(root);
  assert.deepEqual(await fs.readdir(path.join(root, "nested")), []);
  assert.equal(await read(root, "prior"), "v1");
});
