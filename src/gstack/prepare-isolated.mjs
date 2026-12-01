// Called by prepare-gstack in an exclusively allocated runtime with an isolated environment.
import { GSTACK_UPSTREAM_COMMIT, setupGstack } from "./gstack.mjs";
const expectedCommit = process.argv[2] ?? GSTACK_UPSTREAM_COMMIT;
if (!/^[a-f0-9]{40}$/.test(expectedCommit ?? "")) throw new Error("A full gstack Git commit is required.");
const result = await setupGstack({target: process.cwd(), silent:true, expectedCommit});
if (result.status !== "installed") {
  console.error(result.error || "gstack preparation failed.");
  process.exitCode = 1;
}
