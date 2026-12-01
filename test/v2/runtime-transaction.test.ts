import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { applyTransaction, pendingTransactions, recoverTransaction } from "../../packages/core/transaction/index.ts";

const runtime = ".repo-pattern/runtime/mcp/echo/" + "a".repeat(64);
const engine = new URL("../../packages/core/transaction/index.ts",import.meta.url).href;
const claim = {path: "active", before: null, bytes: Buffer.from("enabled")};

async function workspace(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"rp-runtime-txn-"));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  return root;
}

async function stage(dir: string) {
  await fs.mkdir(path.join(dir,"modules"),{mode:0o750});
  await fs.writeFile(path.join(dir,"modules/tool.js"),"fixture",{mode:0o640});
  if (process.platform !== "win32") await fs.symlink("modules/tool.js",path.join(dir,"alias.js"));
}

function crash(root: string, point: string, recovering = false, replacing = false) {
  const script = `import fs from "node:fs/promises"; import path from "node:path";
    import {applyTransaction,recoverTransaction} from ${JSON.stringify(engine)};
    const root = ${JSON.stringify(root)}, target = ${JSON.stringify(runtime)};
    const options = {onStep(event,i) { if(event === ${JSON.stringify(point)}) process.exit(73); }};
    if (${recovering}) await recoverTransaction(root,options);
    else await applyTransaction(root,[{path:"active",before:null,bytes:Buffer.from("enabled")}],
      {...options, directories:[{path:target, canReplace:async () => ${replacing}, async stage(dir) {await fs.writeFile(path.join(dir,"runtime"),"fixture"); if (${JSON.stringify(point)} === "installer") process.exit(73); }}]});`;
  const result = spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",script],{encoding:"utf8"});
  assert.equal(result.status,73,result.stderr);
}

test("installer errors stage all runtimes before any workspace output", async t => {
  const root = await workspace(t);
  const failing = async (dir: string) => {
    await fs.writeFile(path.join(dir,"partial"),"incomplete");
    throw new Error("Install failed");
  };
  await assert.rejects(applyTransaction(root,[claim],{directories:[{path:runtime,stage},{path:"other-runtime",stage:failing}]}),/Install failed/);
  assert.deepEqual(await fs.readdir(root),[]);
  await applyTransaction(root,[claim],{directories:[{path:runtime,stage}]});
  assert.equal(await fs.readFile(path.join(root,runtime,"modules/tool.js"),"utf8"),"fixture");
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(path.join(root,runtime,"modules"))).mode & 0o777,0o750);
    assert.equal((await fs.stat(path.join(root,runtime,"modules/tool.js"))).mode & 0o777,0o640);
    assert.equal(await fs.readlink(path.join(root,runtime,"alias.js")),"modules/tool.js");
  }
});

test("recovery removes uncommitted runtime trees and keeps committed builds", async t => {
  for (const point of ["installer","prepared","reserved","promoted","done"]) {
    const root = await workspace(t);
    crash(root,point);
    if (point === "done") crash(root,"undo",true);
    assert.equal((await recoverTransaction(root)).length,1);
    assert.deepEqual(await fs.readdir(root),[],point);
  }
  const root = await workspace(t);
  crash(root,"committed");
  await recoverTransaction(root);
  assert.equal(await fs.readFile(path.join(root,runtime,"runtime"),"utf8"),"fixture");
  assert.equal(await fs.readFile(path.join(root,"active"),"utf8"),"enabled");
});

test("rollback preserves changes and user-owned destination directories", async t => {
  const root = await workspace(t);
  const dest = path.join(root,runtime);
  await assert.rejects(applyTransaction(root,[claim],{directories:[{path:runtime,stage}], async onStep(event,i) {
    if (event !== "done" || i !== 1) return;
    await fs.writeFile(path.join(dest,"extra"),"user content");
    throw new Error("Activation failed");
  }}), /backups retained.*edited/);
  assert.equal(await fs.readFile(path.join(dest,"extra"),"utf8"),"user content");
  assert.equal((await pendingTransactions(root)).length,1);
  await assert.rejects(fs.access(path.join(root,"active")),{code:"ENOENT"});
  await fs.unlink(path.join(dest,"extra"));
  await recoverTransaction(root);
  assert.deepEqual(await fs.readdir(root),[]);
  await assert.rejects(applyTransaction(root,[claim],{directories:[{path:runtime,stage}], async onStep(event) {
    if (event === "parents") await fs.mkdir(dest,{mode:0o710});
  }}), {code:"EEXIST"});
  assert((await fs.lstat(dest)).isDirectory());
  if (process.platform !== "win32") assert.equal((await fs.lstat(dest)).mode & 0o777,0o710);
});

test("an identically named replacement or a mode change keeps the runtime and its recovery record", async t => {
  const root = await workspace(t);
  crash(root,"promoted");
  const dest = path.join(root,runtime);
  await fs.rename(dest,path.join(root,"original-runtime"));
  await fs.mkdir(dest,{mode:0o700});
  await fs.writeFile(path.join(dest,"runtime"),"fixture");
  await assert.rejects(recoverTransaction(root), /replaced or edited/);
  assert.equal(await fs.readFile(path.join(dest,"runtime"),"utf8"),"fixture");
  await fs.rename(dest,path.join(root,"user-runtime"));
  await fs.rename(path.join(root,"original-runtime"),dest);
  if (process.platform !== "win32") {
    const file = path.join(dest,"runtime");
    const oldMode = (await fs.stat(file)).mode & 0o777;
    await fs.chmod(file,oldMode ^ 0o100);
    await assert.rejects(recoverTransaction(root),/replaced or edited/);
    await fs.chmod(file,oldMode);
  }
  assert.equal((await recoverTransaction(root)).length,1);
  assert.deepEqual(await fs.readdir(root),["user-runtime"]);
});

test("recover returns the captured runtime across each interruption of an ABI replacement", async t => {
  for (const point of ["installer","prepared","captured","reserved","promoted","done","committed"]) {
    const root = await workspace(t);
    const dest = path.join(root,runtime);
    await fs.mkdir(dest,{recursive:true});
    await fs.writeFile(path.join(dest,"runtime"),"original");
    const before = await fs.stat(dest);
    crash(root, point, false, true);
    if (point === "promoted") crash(root,"undo",true);
    assert.equal((await recoverTransaction(root)).length, 1);
    assert.equal(await fs.readFile(path.join(dest,"runtime"),"utf8"), point === "committed" ? "fixture" : "original", point);
    if (point !== "committed") assert.equal((await fs.stat(dest)).ino, before.ino, point);
    assert.deepEqual(await pendingTransactions(root), []);
  }
});

test("a late edit to the captured MCP runtime survives failed activation", async t => {
  const root = await workspace(t);
  const dest = path.join(root, runtime);
  await fs.mkdir(dest, {recursive:true});
  await fs.writeFile(path.join(dest,"runtime"),"old");
  await assert.rejects(applyTransaction(root, [claim], {directories:[{path:runtime,canReplace:async () => true,stage}],
    async onStep(event, index) {
      if (event === "done" && index === 1) {
        const [id] = await pendingTransactions(root);
        await fs.writeFile(path.join(root,".repo-pattern/state/txn",id!,"prior-tree-0","runtime"),"late edit");
      }
    }}), /replaced or edited/);
  assert.equal(await fs.readFile(path.join(dest,"runtime"),"utf8"),"late edit");
  await assert.rejects(fs.access(path.join(root,"active")), {code:"ENOENT"});
  assert.deepEqual(await pendingTransactions(root), []);
});
