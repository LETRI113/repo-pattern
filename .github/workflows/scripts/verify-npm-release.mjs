import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const registry = "https://registry.npmjs.org";
const provenance = "https://slsa.dev/provenance/v1";

async function registryGet(url) {
  const location = new URL(url);
  assert(location.origin === registry && !location.username && !location.password, "Expected a public npm registry URL");
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(location, { redirect: "error", signal: AbortSignal.timeout(30000) });
    if (response.ok) return response;
    await response.body?.cancel();
    const retryable = response.status === 404 || response.status === 429 || response.status >= 500;
    if (!retryable || attempt === 4) throw new Error(`npm registry returned HTTP ${response.status} for ${location.pathname}`);
    await setTimeout(1000 * 2 ** attempt);
  }
}

export async function npmVerifier(cli) {
  // Use the Sigstore implementation bundled with the npm CLI that publishes this format.
  const npm = createRequire(await realpath(cli));
  return createRequire(npm.resolve("libnpmpublish"))("sigstore").verify;
}

export async function verifyRelease(expected, verifyBundle, get = registryGet) {
  const { name, version, integrity, repository, ref, workflow, commit } = expected;
  assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, "Expected the SHA-512 from the local tarball");
  assert.equal(ref, `refs/tags/v${version}`, "Release tag and package version differ");
  assert.match(commit, /^[a-f0-9]{40}$/, "Expected a full Git commit");

  const manifest = await (await get(`${registry}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`)).json();
  assert.equal(manifest.name, name, "Unexpected registry package");
  assert.equal(manifest.version, version, "Unexpected registry version");
  assert.equal(manifest.dist.integrity, integrity, "Registry digest differs from the packed release");
  const published = createHash("sha512");
  for await (const bytes of (await get(manifest.dist.tarball)).body) published.update(bytes);
  const digest = published.digest();
  assert.equal("sha512-" + digest.toString("base64"), integrity, "Downloaded package differs from the packed release");

  assert.equal(manifest.dist.attestations?.provenance?.predicateType, provenance, "Missing npm SLSA v1 provenance");
  const { attestations } = await (await get(manifest.dist.attestations.url)).json();
  const matches = attestations.filter(entry => entry.predicateType === provenance);
  assert.equal(matches.length, 1, "Expected one provenance attestation");
  const { bundle } = matches[0];
  await verifyBundle(bundle, {
    certificateIssuer: "https://token.actions.githubusercontent.com",
    certificateIdentityURI: `${repository}/${workflow}@${ref}`
  });
  assert.equal(bundle.dsseEnvelope.payloadType, "application/vnd.in-toto+json");
  const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, "base64").toString("utf8"));
  assert.equal(statement._type, "https://in-toto.io/Statement/v1");
  assert.equal(statement.predicateType, provenance);
  assert.equal(statement.subject.length, 1);
  assert.equal(statement.subject[0].name, `pkg:npm/${name.replace(/^@/, "%40")}@${version}`, "Unexpected attested package");
  assert.equal(statement.subject[0].digest.sha512, digest.toString("hex"), "Unexpected attested digest");
  const build = statement.predicate.buildDefinition;
  assert.equal(build.buildType, "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1");
  const origin = build.externalParameters.workflow;
  assert.equal(origin.repository, repository, "Unexpected workflow repository");
  assert.equal(origin.ref, ref, "Unexpected workflow tag");
  assert.equal(origin.path, workflow, "Unexpected workflow path");
  const source = build.resolvedDependencies.filter(dep => dep.uri === `git+${repository}@${ref}`);
  assert.equal(source.length, 1, "Expected the release repository and tag in provenance");
  assert.equal(source[0].digest.gitCommit, commit, "Attested Git commit differs from the selected commit");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const expected = {
    name: env.PUBLISHED_NAME, version: env.PUBLISHED_VERSION, integrity: env.PACKED_INTEGRITY,
    repository: `https://github.com/${env.GITHUB_REPOSITORY}`, ref: env.GITHUB_REF,
    workflow: ".github/workflows/nodejs-package.yml", commit: env.RELEASE_COMMIT
  };
  await verifyRelease(expected, await npmVerifier(process.argv[2]));
  console.log(`Verified ${expected.name}@${expected.version}, ${expected.integrity}, commit ${expected.commit} and signed GitHub workflow provenance.`);
}
