import assert from "node:assert/strict";
import { isDeepStrictEqual as equal } from "node:util";
import { mergeToml } from "./toml-contributions.ts";
import { jsonBytes, type Claim, type DesiredFile } from "./model.ts";

type Dict = Record<string, unknown>;
function record(value: unknown): value is Dict {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function safeKey(key: string) {
  if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error("Reserved config key: " + key);
}

function readNativeJson(text: string): Dict {
  try {
    const parsed = JSON.parse(text || "{}");
    assert(record(parsed));
    return parsed;
  } catch {
    // Parsers can include the exact source and credentials in their error messages.
    throw new Error("Invalid native JSON configuration");
  }
}

function addKeys(current: Dict, desired: Dict, containers?: string[], path: string[] = []): Dict {
  const additions: Dict = Object.create(null);
  for (const [key, value] of Object.entries(desired)) {
    safeKey(key);
    if (!Object.hasOwn(current, key)) { current[key] = value; additions[key] = value; continue; }
    const existing = current[key];
    if (equal(existing, value)) continue;
    const subpath = [...path,key];
    if (record(existing) && record(value)) {
      containers?.push(JSON.stringify(subpath));
      const added = addKeys(existing, value, containers, subpath);
      if (Object.keys(added).length) additions[key] = added;
    } else if (Array.isArray(existing) && Array.isArray(value)) {
      if (key === "args") throw new Error("Existing launcher arguments differ at " + subpath.join("."));
      containers?.push(JSON.stringify(subpath));
      const added = value.filter(item => !existing.some(x => equal(x, item)));
      if (added.length) { existing.push(...added); additions[key] = added; }
    } else throw new Error("Existing native setting conflicts at " + key);
  }
  return additions;
}

function removeKeys(current: Dict, previous: Dict, containers: Set<string>, path: string[] = []) {
  for (const [key, value] of Object.entries(previous)) {
    safeKey(key);
    const actual = current[key];
    if (!Object.hasOwn(current, key)) throw new Error("Managed setting missing at " + key);
    const subpath = [...path,key];
    if (equal(actual, value) && !containers.has(JSON.stringify(subpath))) { delete current[key]; continue; }
    if (record(actual) && record(value)) removeKeys(actual, value, containers, subpath);
    else if (Array.isArray(actual) && Array.isArray(value)) {
      for (const item of value) {
        const i = actual.findIndex(x => equal(x, item));
        if (i < 0) throw new Error("Managed list entry changed at " + key);
        actual.splice(i, 1);
      }
    } else throw new Error("Managed setting changed at " + key);
  }
}

const markers = {
  block: ["<!-- repo-pattern:begin -->", "<!-- repo-pattern:end -->"],
  gitignore: ["# repo-pattern:begin", "# repo-pattern:end"],
} as const;

function withoutBlock(text: string, format: keyof typeof markers, claim?: Claim) {
  const [begin, end] = markers[format];
  const contribution = claim?.contribution;
  if (!text.includes(begin) && !text.includes(end) && !contribution) return text;
  if (!contribution || text.split(begin).length !== 2 || text.split(end).length !== 2 || !text.includes(contribution)) {
    throw new Error("Managed block markers are ambiguous or its content changed");
  }
  return text.replace(contribution, "");
}

export function mergeContribution(current: Buffer | null, claim?: Claim, desired?: DesiredFile, path = desired?.path) {
  const format = desired?.format ?? claim?.format ?? "file";
  if (claim && format !== claim.format) throw new Error("Managed file format changed");
  const text = current === null ? "" : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(current);
  const payload = desired && Buffer.from(desired.bytes).toString("utf8");
  if (format === "json") {
    const object = readNativeJson(text);
    const receiptPrefix = "json-edits:";
    if (claim?.contribution) {
      const previous = claim.contribution.startsWith(receiptPrefix)
        ? JSON.parse(claim.contribution.slice(receiptPrefix.length))
        : {diff:JSON.parse(claim.contribution), containers:[]};
      removeKeys(object, previous.diff, new Set(previous.containers));
    }
    const containers: string[] = [];
    const diff = desired ? addKeys(object, JSON.parse(payload!), containers) : {};
    const contribution = Object.keys(diff).length ? receiptPrefix + JSON.stringify({diff,containers}) : undefined;
    if (!claim?.contribution && !contribution) return { bytes: current, contribution };
    const bytes = !desired && claim?.created && !Object.keys(object).length ? null : jsonBytes(object);
    return { bytes, contribution };
  }
  if (format === "toml") {
    const result = mergeToml(text, claim?.contribution, payload, addKeys);
    const bytes = !result.text && (claim?.created || current === null) ? null : Buffer.from(result.text);
    return { bytes, contribution: result.contribution };
  }
  if (format !== "block") throw new Error("Unexpected shared file format " + format);
  const style = path?.endsWith("/.gitignore") ? "gitignore" : "block";
  const original = withoutBlock(text, style, claim);
  const check = desired?.blockSatisfiedBy;
  if (check?.matches(original, check.directory)) return { bytes: Buffer.from(original), unowned: true };
  if (payload && markers[style].some(marker => payload.includes(marker))) throw new Error("Reserved marker in contribution");
  const [start, end] = markers[style];
  const separator = style === "gitignore" && original && !original.endsWith("\n") ? "\n" : "";
  const contribution = payload ? separator + start + "\n" + payload.trimEnd() + "\n" + end + "\n" : undefined;
  const result = style === "gitignore" ? original + (contribution ?? "") : (contribution ?? "") + original;
  const removeEmptyFile = !desired && !result && (claim?.created || current === null);
  return { bytes: removeEmptyFile ? null : Buffer.from(result), contribution };
}
