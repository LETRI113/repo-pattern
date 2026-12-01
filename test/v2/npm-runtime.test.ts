import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { renderWorkspace } from "../../packages/adapters/index.ts";
import { defaultManifest, hash, jsonBytes, lockPath, manifestPath } from "../../packages/core/model.ts";
import { runWorkspace } from "../../packages/cli/workspace.ts";
import { npmLockPath, parseNpmRuntime, resolveNpmRuntime, runtimePath } from "../../packages/packs/npm-lock.ts";
import { parse } from "smol-toml";

test("npm ci installs the locked transitive tree once and replays offline; missing tarballs fail before host activation", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(),"repo-pattern-runtime-test-"));
  t.after(() => fs.rm(tmp,{force:true,recursive:true}));
  const cache = path.join(tmp,"npm-cache");
  const previous = process.env.npm_config_cache;
  process.env.npm_config_cache = cache;
  t.after(() => { if (previous) process.env.npm_config_cache = previous; else delete process.env.npm_config_cache; });
  const pkg = "fixture-mcp";
  const dep = "fixture-tool";
  const version = "1.0.0";
  const sourceRoot = path.join(tmp,"sources");
  await fs.mkdir(path.join(sourceRoot,"mcp/servers"),{recursive:true});
  await fs.writeFile(path.join(sourceRoot,"mcp/servers/fixture.json"),jsonBytes({fixture:{command:"npx",args:["-y",pkg + "@" + version,"serve"],env:{TEST_API_KEY:"${TEST_API_KEY}"}}}));
  // Seed two local packuments in the same cache npm uses. No registry or network listener is needed.
  const globalModules = process.env.npm_execpath ? "" : execFileSync("npm",["root","-g"],{encoding:"utf8"}).trim();
  const npmRequire = createRequire(process.env.npm_execpath || path.join(globalModules,"npm/package.json"));
  const cacheStore = npmRequire("cacache");
  const entries: Record<string,unknown> = {};
  for (const [name,manifest,js] of [
    [dep,{},"module.exports = 'locked transitive dependency'"],
    [pkg,{bin:{fixture:"index.js"},dependencies:{[dep]:"^1.0.0"}},"console.log(require('fixture-tool'), process.argv[2])"]
  ] as const) {
    const dir = path.join(tmp,name);
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir,"package.json"),jsonBytes({name,version,...manifest}));
    await fs.writeFile(path.join(dir,"index.js"),js);
    const archive = name + "-" + version + ".tgz";
    // The test runner is started by npm on CI; find its JS CLI on Windows.
    const npm = (args: string[]) => {
      if (process.env.npm_execpath) execFileSync(process.execPath,[process.env.npm_execpath,...args],{cwd:dir,stdio:"pipe"});
      else execFileSync("npm",args,{cwd:dir,stdio:"pipe"});
    };
    npm(["pack","--ignore-scripts","--offline","--loglevel=error"]);
    npm(["cache","add",archive,"--offline","--ignore-scripts","--no-audit"]);
    const integrity = "sha512-" + createHash("sha512").update(await fs.readFile(path.join(dir,archive))).digest("base64");
    const url = "https://registry.npmjs.org/" + name;
    const tarball = url + "/-/" + archive;
    const packument = {name,"dist-tags":{latest:version},versions:{[version]:{name,version,...manifest,dist:{integrity,tarball}}}};
    for (const accept of ["application/json","application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*"]) {
      await cacheStore.put(path.join(cache,"_cacache"),"make-fetch-happen:request-cache:" + url,Buffer.from(JSON.stringify(packument)),{
        metadata:{time:Date.now(),url,reqHeaders:{accept},resHeaders:{"cache-control":"public, max-age=86400","content-type":"application/json"},options:{compress:true}}
      });
    }
    entries["node_modules/" + name] = {integrity};
  }
  const seed = async (name:string, lock?:string) => {
    const root = path.join(tmp,name);
    await fs.mkdir(root);
    if (lock) {
      await fs.mkdir(path.dirname(path.join(root,npmLockPath("fixture"))),{recursive:true});
      await fs.writeFile(path.join(root,npmLockPath("fixture")),lock);
    }
    await fs.writeFile(path.join(root,manifestPath),jsonBytes({...defaultManifest(["claude","codex"]),mcpServers:["fixture"]}));
    return root;
  };
  const run = (root:string, command:"plan"|"apply"|"doctor"|"uninstall", offline:boolean) => runWorkspace({root,sourceRoot,command,offline,backup:false,dryRun:false},renderWorkspace);
  const root = await seed("project");
  assert.equal((await run(root,"plan",true)).status,0);
  assert.deepEqual(await fs.readdir(root),[manifestPath]);
  assert.equal((await run(root,"apply",false)).status,0);
  const lock = await fs.readFile(path.join(root,npmLockPath("fixture")),"utf8");
  const runtime = parseNpmRuntime("fixture",pkg,version,lock);
  assert.equal(JSON.parse(lock).packages["node_modules/" + dep].version,version);
  const config = JSON.parse(await fs.readFile(path.join(root,".mcp.json"),"utf8")).mcpServers.fixture;
  assert.deepEqual(config,{command:"node",args:[runtimePath(runtime)+"/node_modules/fixture-mcp/index.js","serve"],env:{TEST_API_KEY:"${TEST_API_KEY}"}});
  const toml = parse(await fs.readFile(path.join(root,".codex/config.toml"),"utf8")) as any;
  assert.deepEqual(toml.mcp_servers.fixture.args,config.args);
  assert.deepEqual(toml.mcp_servers.fixture.env_vars,["TEST_API_KEY"]);
  assert.equal(execFileSync(process.execPath,config.args,{cwd:root,encoding:"utf8"}).trim(),"locked transitive dependency serve");
  const receipt = path.join(root,runtimePath(runtime),"receipt.json");
  const mtime = (await fs.stat(receipt)).mtimeMs;
  assert.equal((await run(root,"apply",true)).status,0);
  assert.equal((await fs.stat(receipt)).mtimeMs,mtime);
  assert.equal((await run(root,"doctor",true)).status,0);
  const sharedInputs = [".repo-pattern/lock.json", ".mcp.json", ".codex/config.toml"];
  const snapshot = () => Promise.all(sharedInputs.map(file => fs.readFile(path.join(root,file))));
  const originalInputs = await snapshot();
  const originalReceipt = JSON.parse(await fs.readFile(receipt, "utf8"));
  const otherAbi = jsonBytes({...originalReceipt, abi:String(Number(originalReceipt.abi) + 1)});
  await fs.writeFile(receipt, otherAbi);
  const reinstall = await run(root, "plan", true);
  assert.equal(reinstall.status, 0);
  assert(reinstall.steps.some(s => s.action === "install-runtime" && s.path === runtimePath(runtime)));
  assert.deepEqual(await fs.readFile(receipt), otherAbi);
  const note = path.join(path.dirname(receipt), "user-note");
  await fs.writeFile(note, "keep");
  await assert.rejects(run(root, "apply", true), /Modified MCP installation retained/);
  assert.equal(await fs.readFile(note,"utf8"), "keep");
  await fs.unlink(note);
  assert.equal((await run(root, "apply", true)).status, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(receipt, "utf8")), originalReceipt);
  assert.deepEqual(await snapshot(), originalInputs);
  assert.equal((await run(root, "doctor", true)).status, 0);
  const pin = JSON.parse(await fs.readFile(path.join(root,".repo-pattern/lock.json"),"utf8")).sources[0];
  assert.equal(pin.integrity,"sha256:" + runtime.digest);
  const priorVersion = "0.9.0";
  const prior = JSON.parse(lock);
  prior.packages[""].dependencies[pkg] = priorVersion;
  prior.packages["node_modules/" + pkg].version = priorVersion;
  prior.packages["node_modules/retired"] = {...prior.packages["node_modules/" + dep], privateNote:"PRIVATE-SENTINEL"};
  delete prior.packages["node_modules/" + dep];
  const priorLock = JSON.stringify(prior);
  const review = await seed("review", priorLock);
  const previousPin = {...pin, revision:priorVersion, integrity:"sha256:" + hash(priorLock)};
  await fs.writeFile(path.join(review,lockPath),jsonBytes({schemaVersion:2,sources:[previousPin],artifacts:{}}));
  const unchanged = await resolveNpmRuntime(review,"fixture",pkg,priorVersion,true);
  assert.equal(unchanged.changes,undefined);
  const expectedReview = {pack:"mcp:fixture",from:priorVersion,to:version,dependencies:[
    {path:"node_modules/" + pkg,change:"modified",from:priorVersion,to:version},
    {path:"node_modules/" + dep,change:"added",from:null,to:version},
    {path:"node_modules/retired",change:"deleted",from:version,to:null},
  ]};
  const update = {root:review, sourceRoot, command:"update" as const, pack:"mcp:fixture", offline:true, backup:true, dryRun:false};
  const preview = await runWorkspace({...update,dryRun:true},renderWorkspace);
  assert.equal(preview.status,0);
  assert.deepEqual(preview.upstream,[expectedReview]);
  assert(!JSON.stringify(preview).includes("PRIVATE-SENTINEL"));
  const cli = new URL("../../packages/cli/index.ts",import.meta.url).href;
  const script = `import {runCli} from ${JSON.stringify(cli)}; process.exitCode = await runCli(process.argv.slice(2),process.argv[1]);`;
  const args = ["--import","tsx","--input-type=module","-e",script,sourceRoot,"update","mcp:fixture",
    "--on-conflict=backup","--target",review,"--offline","--dry-run"];
  const human = execFileSync(process.execPath,args,{encoding:"utf8"});
  assert.match(human,/deleted  "node_modules\/retired"  1\.0\.0 -> absent/);
  assert(!human.includes("PRIVATE-SENTINEL"));
  assert.deepEqual(JSON.parse(execFileSync(process.execPath,[...args,"--json"],{encoding:"utf8"})).upstream,[expectedReview]);
  const declined = await runWorkspace({...update,confirmUpdate:async result => {
    assert.deepEqual(result.upstream,preview.upstream);
    return false;
  }},renderWorkspace);
  assert.match(declined.findings.join(" "),/cancelled/);
  assert.equal(await fs.readFile(path.join(review,npmLockPath("fixture")),"utf8"),priorLock);
  await assert.rejects(fs.access(path.join(review,".repo-pattern/runtime")),{code:"ENOENT"});
  await assert.rejects(fs.access(path.join(review,".mcp.json")),{code:"ENOENT"});
  const approved = await runWorkspace(update,renderWorkspace);
  assert.deepEqual(approved.upstream,preview.upstream);
  assert.equal(approved.status,0);
  const active = JSON.parse(await fs.readFile(path.join(review,".mcp.json"),"utf8")).mcpServers.fixture;
  assert.equal(execFileSync(process.execPath,active.args,{cwd:review,encoding:"utf8"}).trim(),"locked transitive dependency serve");
  assert.equal((await runWorkspace({...update,dryRun:true},renderWorkspace)).upstream,undefined);
  const batch = await seed("batch-error");
  const bad = {...runtime,name:"broken",binary:"node_modules/fixture-mcp/missing.js"};
  await assert.rejects(runWorkspace({root:batch,sourceRoot,command:"apply",offline:true,backup:false,dryRun:false},
    async () => ({files:[],findings:[],sources:[],npmRuntimes:[runtime,bad]})), /Missing binary/);
  assert.deepEqual(await fs.readdir(batch),[manifestPath]);
  const gitOptions = {cwd:root, encoding:"utf8" as const, stdio:"pipe" as const};
  execFileSync("git", ["init", "-q"], gitOptions);
  execFileSync("git", ["-c","core.autocrlf=false","add","--", manifestPath, lockPath, npmLockPath("fixture"),
    "AGENTS.md","CLAUDE.md",".mcp.json",".codex/config.toml",".claude/settings.json"], gitOptions);
  execFileSync("git", ["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","core.hooksPath=" + os.devNull,
    "commit","-qm","Reviewed workspace"], gitOptions);
  const clone = path.join(tmp,"clone");
  execFileSync("git", ["clone","-q","-c","core.autocrlf=true",root,clone], gitOptions);
  const checkoutLock = path.join(clone, npmLockPath("fixture"));
  const checkoutBytes = await fs.readFile(checkoutLock);
  assert(checkoutBytes.includes("\r\n"));
  const sharedLock = await fs.readFile(path.join(clone,lockPath));
  assert.equal((await run(clone,"apply",true)).status,0);
  assert.equal(execFileSync(process.execPath,config.args,{cwd:clone,encoding:"utf8"}).trim(),"locked transitive dependency serve");
  assert.deepEqual(await fs.readFile(checkoutLock), checkoutBytes);
  assert.deepEqual(await fs.readFile(path.join(clone,lockPath)), sharedLock);
  assert.equal((await run(clone,"doctor",true)).status,0);
  assert(!(npmLockPath("fixture") in JSON.parse(await fs.readFile(path.join(clone,".repo-pattern/state/ledger.json"),"utf8")).files));
  const transitive = (entries["node_modules/" + dep] as {integrity:string}).integrity;
  const hex = Buffer.from(transitive.slice(7),"base64").toString("hex");
  await fs.rm(path.join(cache,"_cacache/content-v2/sha512",hex.slice(0,2),hex.slice(2,4),hex.slice(4)));
  const cold = await seed("missing",lock);
  await assert.rejects(run(cold,"apply",true),/npm offline runtime operation failed/);
  for (const rel of [runtimePath(runtime),".mcp.json",".codex/config.toml",".repo-pattern/lock.json"]) await assert.rejects(fs.access(path.join(cold,rel)));
  assert.equal((await run(root,"uninstall",true)).status,0);
  assert.equal(await fs.readFile(path.join(root,npmLockPath("fixture")),"utf8"),lock);
  assert.equal((await run(root,"apply",true)).status,0);
  if (process.platform !== "win32") {
    const executable = path.join(root, config.args[0]);
    const mode = (await fs.stat(executable)).mode & 0o777;
    await fs.chmod(executable, mode ^ 0o100);
    await assert.rejects(run(root, "plan", true), /differs from its receipt/);
    await fs.chmod(executable, mode);
    const link = path.join(root, runtimePath(runtime), "node_modules", "external");
    await fs.symlink(path.join(root, manifestPath), link);
    await assert.rejects(run(root, "plan", true), /External symlink in npm runtime/);
    await fs.unlink(link);
    assert.equal((await run(root, "plan", true)).status, 0);
  }
  await fs.appendFile(path.join(root,config.args[0]),"// drift");
  const drift = await run(root,"doctor",true);
  assert.equal(drift.status,3);
  assert.match(drift.findings.join(" "),/differs from its receipt/);
  await fs.appendFile(path.join(root,npmLockPath("fixture"))," ");
  await assert.rejects(run(root,"apply",true),/changed reviewed npm lock/);
});

test("a legacy CRLF digest stays valid on LF checkout and rejects other edits", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "rp-lock-eol-"));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const name = "fixture";
  const file = path.join(root,npmLockPath(name));
  await fs.mkdir(path.dirname(file), {recursive:true});
  const lock = jsonBytes({lockfileVersion:3, packages:{
    "": {dependencies:{demo:"1.0.0"}},
    "node_modules/demo": {version:"1.0.0", bin:{demo:"run.js"}, resolved:"https://registry.npmjs.org/demo/-/demo-1.0.0.tgz",
      integrity:"sha512-" + Buffer.alloc(64,7).toString("base64")}
  }}).toString("utf8");
  const crlf = lock.replaceAll("\n","\r\n");
  await fs.writeFile(file,crlf);
  const resolve = () => resolveNpmRuntime(root,name,"demo","1.0.0",true);
  assert.equal((await resolve()).digest,hash(lock));
  assert.equal(await fs.readFile(file,"utf8"),crlf);
  await fs.writeFile(path.join(root,lockPath),jsonBytes({schemaVersion:2,artifacts:{},
    sources:[{name:"mcp:fixture",source:"npm:demo",revision:"1.0.0",integrity:"sha256:" + hash(crlf)}]}));
  await fs.writeFile(file,lock);
  const legacy = await resolve();
  assert.equal(legacy.digest,hash(crlf));
  assert.equal(legacy.lock,crlf);
  for (const edited of [lock + " ",lock.replace("run.js","changed.js")]) {
    await fs.writeFile(file,edited);
    await assert.rejects(resolve,/changed reviewed npm lock/);
  }
});

test("lock validation excludes unverified packages, credentials and executables outside the package", () => {
  const root = {dependencies:{"fixture-mcp":"1.0.0"}};
  const valid = {version:"1.0.0",resolved:"https://registry.npmjs.org/fixture-mcp/-/fixture-mcp-1.0.0.tgz",
    integrity:"sha512-" + Buffer.alloc(64,7).toString("base64"),bin:{fixture:"index.js"}};
  const parseLock = (entry:Record<string,unknown>, other = {}) => parseNpmRuntime("fixture","fixture-mcp","1.0.0",
    JSON.stringify({lockfileVersion:3,packages:{"":root,"node_modules/fixture-mcp":entry,...other}}));
  assert.throws(() => parseLock(valid,{"node_modules/transitive":{...valid,integrity:undefined}}),/Missing SHA-512/);
  assert.throws(() => parseLock({...valid,resolved:"https://user:token@registry.npmjs.org/pkg.tgz"}),/Unexpected npm registry/);
  assert.throws(() => parseLock({...valid,bin:{fixture:"../another-entry.js"}}),/Invalid workspace path/);
  assert.throws(() => parseLock({...valid,link:true}),/Invalid dependency/);
});
