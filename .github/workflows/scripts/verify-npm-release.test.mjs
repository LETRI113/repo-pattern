import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { verifyRelease } from "./verify-npm-release.mjs";

function fixture() {
  const bytes = Buffer.from("packed release");
  const digest = createHash("sha512").update(bytes).digest();
  const expected = {
    name: "@team/cli", version: "1.0.0", integrity: "sha512-" + digest.toString("base64"),
    repository: "https://github.com/team/cli", ref: "refs/tags/v1.0.0",
    workflow: ".github/workflows/nodejs-package.yml", commit: "a".repeat(40)
  };
  const { name, version, repository, ref, workflow, integrity, commit } = expected;
  const predicateType = "https://slsa.dev/provenance/v1";
  const statement = {
    _type: "https://in-toto.io/Statement/v1", predicateType,
    subject: [{ name: "pkg:npm/%40team/cli@1.0.0", digest: { sha512: digest.toString("hex") } }],
    predicate: { buildDefinition: {
      buildType: "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
      externalParameters: { workflow: { repository, ref, path: workflow } },
      resolvedDependencies: [{ uri: `git+${repository}@${ref}`, digest: { gitCommit: commit } }]
    } }
  };
  const manifest = { name, version, dist: { integrity,
    tarball: "https://registry.npmjs.org/@team/cli/-/cli-1.0.0.tgz",
    attestations: { url: "https://registry.npmjs.org/-/npm/v1/attestations/@team%2fcli@1.0.0", provenance: { predicateType } }
  } };
  const contents = { bytes, statement, manifest };
  const get = async url => {
    if (url === manifest.dist.tarball) return new Response(contents.bytes);
    if (url === "https://registry.npmjs.org/%40team%2Fcli/1.0.0") return Response.json(manifest);
    assert.equal(url, manifest.dist.attestations.url);
    return Response.json({ attestations: [{ predicateType, bundle: { dsseEnvelope: {
      payloadType: "application/vnd.in-toto+json", payload: Buffer.from(JSON.stringify(statement)).toString("base64")
    } } }] });
  };
  const verify = async (bundle, options) => {
    assert(bundle.dsseEnvelope);
    assert.deepEqual(options, {
      certificateIssuer: "https://token.actions.githubusercontent.com",
      certificateIdentityURI: `${repository}/${workflow}@${ref}`
    });
  };
  return { ...contents, contents, run: (verifier = verify) => verifyRelease(expected, verifier, get) };
}

test("verifies each published byte, workflow signature, package identity and Git source", async () => {
  await fixture().run();
  await assert.rejects(fixture().run(async () => { throw Error("invalid signature"); }), /invalid signature/);
});

for (const [label, change, reason] of [
  ["another registry package", f => { f.manifest.name = "cli"; }, /registry package/],
  ["another registry version", f => { f.manifest.version = "2.0.0"; }, /registry version/],
  ["mismatched registry digest", f => { f.manifest.dist.integrity = "other"; }, /Registry digest/],
  ["different bytes", f => { f.contents.bytes = Buffer.from("different"); }, /Downloaded package/],
  ["missing provenance", f => { delete f.manifest.dist.attestations; }, /Missing npm/],
  ["another package in the statement", f => { f.statement.subject[0].name = "pkg:npm/other@1.0.0"; }, /attested package/],
  ["another attested digest", f => { f.statement.subject[0].digest.sha512 = "other"; }, /attested digest/],
  ["another repository", f => { f.statement.predicate.buildDefinition.externalParameters.workflow.repository += "-fork"; }, /workflow repository/],
  ["another workflow", f => { f.statement.predicate.buildDefinition.externalParameters.workflow.path = "other"; }, /workflow path/],
  ["another tag", f => { f.statement.predicate.buildDefinition.externalParameters.workflow.ref = "refs/heads/main"; }, /workflow tag/],
  ["another source URI", f => { f.statement.predicate.buildDefinition.resolvedDependencies[0].uri = "other"; }, /release repository/],
  ["another commit", f => { f.statement.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = "b".repeat(40); }, /Attested Git commit/]
]) {
  test(`rejects ${label}`, async () => {
    const f = fixture();
    change(f);
    await assert.rejects(f.run(), reason);
  });
}
