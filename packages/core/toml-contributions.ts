import { isDeepStrictEqual as equal } from "node:util";
import { parse, stringify } from "smol-toml";
import { hash } from "./model.ts";

type Table = Record<string, unknown>;
type Leaf = { keys: string[]; value: unknown };
type Merge = (current: Table, desired: Table) => Table;
const marker = "# repo-pattern:toml:";
const begin = "# repo-pattern:begin";
const end = "# repo-pattern:end";
const receiptPrefix = "toml-edits:";
const ambiguous = () => new Error("Managed TOML markers are ambiguous or a managed value changed");

export function readNativeToml(text: string): Table {
  try { return parse(text); }
  catch { throw new Error("Invalid native TOML configuration"); }
}

function table(value: unknown): value is Table {
  return !!value && typeof value === "object" && [null,Object.prototype].includes(Object.getPrototypeOf(value));
}

function leaves(data: Table, path: string[] = []): Leaf[] {
  return Object.entries(data).flatMap(([key,value]) => {
    const keys = [...path,key];
    return table(value) && Object.keys(value).length ? leaves(value,keys) : [{keys,value}];
  });
}

function nested({ keys, value }: Leaf): Table {
  return keys.reduceRight((child,key) => ({[key]: child}), value) as Table;
}

function lookup(data: Table, keys: string[]): unknown {
  let value: unknown = data;
  for (const key of keys) value = table(value) ? value[key] : undefined;
  return value;
}

function matches(candidate: string, expected: Table) {
  try { return equal(parse(candidate),expected); }
  catch { return false; }
}

// Ask the parser which table a header declares, including quoted or dotted names.
// Every candidate insertion is subsequently parsed in the full source context.
function* fieldPositions(text: string, keys: string[]) {
  yield {offset:0,count:0};
  for (const line of text.matchAll(/^[ \t]*\[(?!\[)[^\r\n]+(?:\r?\n|$)/gm)) {
    let header: Table;
    try { header = parse(line[0] + "\n__probe__ = true"); } catch { continue; }
    for (let count = 1; count < keys.length; count++) {
      if (lookup(header,[...keys.slice(0,count),"__probe__"]) === true) yield {offset:line.index! + line[0].length,count};
    }
  }
}

function insert(text: string, leaf: Leaf, expected: Table, array: boolean) {
  const id = hash(JSON.stringify(leaf.keys)).slice(0,20);
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  function tryAt(offset: number, body: string, prefix = "") {
    const kind = !prefix ? "plain" : prefix === nl ? "line" : "comma";
    const fragment = prefix + marker + id + ":" + kind + nl + body + nl + marker + id + ":end" + nl;
    const candidate = text.slice(0,offset) + fragment + text.slice(offset);
    if (matches(candidate,expected)) return {text:candidate,fragment};
  }
  if (array) {
    // Only env_vars is an unordered allowlist. Combining incompatible command arguments
    // would silently change the process the user chose to run.
    if (leaf.keys.at(-1) !== "env_vars" || !Array.isArray(leaf.value) || !leaf.value.every(v => typeof v === "string")) {
      throw new Error("Existing native setting conflicts at " + leaf.keys.join("."));
    }
    const body = leaf.value.map(value => JSON.stringify(value)).join(", ") + ",";
    for (const close of text.matchAll(/\]/g)) {
      for (const prefix of [nl,"," + nl]) {
        const result = tryAt(close.index!,body,prefix);
        if (result) return result;
      }
    }
  } else {
    const assignment = stringify({value:leaf.value}).trimEnd();
    if (!assignment.startsWith("value = ")) throw new Error("Unsupported TOML assignment at " + leaf.keys.join("."));
    for (const {offset,count} of fieldPositions(text,leaf.keys)) {
      const key = leaf.keys.slice(count).map(k => /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)).join(".");
      const result = tryAt(offset,key + assignment.slice("value".length),offset && text[offset-1] !== "\n" ? nl : "");
      if (result) return result;
    }
  }
  throw new Error("Cannot safely merge existing TOML at " + leaf.keys.join("."));
}

function render(original: string, desired: Table, merge: Merge) {
  const expected = readNativeToml(original);
  for (const {keys,value} of leaves(desired)) {
    const existing = lookup(expected,keys);
    if (Array.isArray(existing) && Array.isArray(value) && keys.at(-1) !== "env_vars" && !equal(existing,value)) {
      throw new Error("Existing native setting conflicts at " + keys.join("."));
    }
  }
  const diff = merge(expected,desired);
  if (!Object.keys(diff).length) return {text:original,contribution:undefined};
  const formatted = stringify(diff);
  if ([begin,end,marker].some(token => formatted.includes(token))) throw new Error("Reserved marker in TOML contribution");
  const block = begin + "\n" + formatted.trimEnd() + "\n" + end + "\n";
  if (matches(block + original,expected)) return {text:block + original,contribution:block};

  let text = original;
  const fragments = [];
  for (const leaf of leaves(diff)) {
    const next = readNativeToml(text);
    const array = Array.isArray(lookup(next,leaf.keys));
    merge(next,nested(leaf));
    const result = insert(text,leaf,next,array);
    fragments.push(result.fragment);
    text = result.text;
  }
  if (!matches(text,expected)) throw ambiguous();
  return {text,contribution:receiptPrefix + JSON.stringify({diff,fragments})};
}

function fragmentsInClone(text: string) {
  const pattern = /^# repo-pattern:toml:([a-f0-9]{20}):(plain|line|comma)(\r?\n)[\s\S]*?^# repo-pattern:toml:\1:end\r?\n/gm;
  return [...text.matchAll(pattern)].map(match => {
    const prefix = match[2] === "plain" ? "" : (match[2] === "comma" ? "," : "") + match[3];
    return prefix + match[0];
  });
}

function strip(text: string, fragments: string[]) {
  if (!Array.isArray(fragments) || !equal(fragmentsInClone(text).sort(), [...fragments].sort())) throw ambiguous();
  for (const fragment of fragments) {
    if (typeof fragment !== "string" || !fragment.includes(marker) || text.split(fragment).length !== 2) throw ambiguous();
    text = text.replace(fragment, () => "");
  }
  if ([marker,begin,end].some(token => text.includes(token))) throw ambiguous();
  return text;
}

function verifyBindings(text: string, original: string, diff: Table, merge: Merge) {
  const expected = readNativeToml(original);
  const actual = readNativeToml(text);
  merge(expected,readNativeToml(stringify(diff)));
  for (const leaf of leaves(diff)) {
    if (leaf.keys.at(-1) !== "env_vars") continue;
    const current = lookup(actual,leaf.keys);
    const required = lookup(expected,leaf.keys);
    // User entries can also be appended after the managed fragment. Keep their
    // exact order on disk while checking that the same allowlist is reconstructed.
    if (Array.isArray(current) && Array.isArray(required) && current.every(v => typeof v === "string") &&
        required.every(v => typeof v === "string") && equal([...current].sort(), [...required].sort())) {
      current.splice(0,current.length,...required);
    }
  }
  if (!equal(actual,expected)) throw ambiguous();
}

function stripBlock(text: string, receipt: string, merge: Merge) {
  const diff = readNativeToml(receipt);
  const original = text.replace(receipt, () => "");
  try {
    verifyBindings(text, original, diff, merge);
    return original;
  } catch (error) {
    // A marker is a TOML comment. User fields following it may still belong
    // to the last table declared inside the block. Keep that header if the
    // parser confirms that every remaining value stays in its original table.
    const header = [...receipt.matchAll(/^\[[^\r\n]+\]\n/gm)].at(-1)?.[0];
    if (!header) throw error;
    const scoped = text.replace(receipt, () => header);
    verifyBindings(text, scoped, diff, merge);
    return scoped;
  }
}

export function mergeToml(text: string, receipt: string | undefined, payload: string | undefined, merge: Merge) {
  let original = text;
  const desired = payload === undefined ? undefined : readNativeToml(payload);
  if (!receipt && text.includes(begin)) {
    // A fresh clone can already have some policy keys outside its managed block.
    // Reconstruct the missing keys from the original and compare after Git EOL conversion.
    const canonical = text.replaceAll("\r\n", "\n");
    const closing = "\n" + end + "\n";
    const close = canonical.indexOf(closing);
    if (!desired || !canonical.startsWith(begin + "\n") || close < 0 || canonical.includes(marker) ||
        canonical.split(begin).length !== 2 || canonical.split(end).length !== 2) throw ambiguous();
    const base = canonical.slice(close + closing.length);
    if (render(base,desired,merge).text !== canonical) throw ambiguous();
    return {text,contribution:undefined};
  }
  if (receipt?.startsWith(receiptPrefix)) {
    const {fragments,diff} = JSON.parse(receipt.slice(receiptPrefix.length));
    original = strip(text,fragments);
    verifyBindings(text,original,diff,merge);
  } else if (receipt || text.includes(begin) || text.includes(end)) {
    if (!receipt?.startsWith(begin + "\n") || !receipt.endsWith(end + "\n") ||
        text.includes(marker) || text.split(begin).length !== 2 || text.split(end).length !== 2 || !text.includes(receipt)) throw ambiguous();
    original = stripBlock(text, receipt, merge);
  } else if (text.includes(marker)) {
    // A clean clone has a shared config but no local ownership ledger.
    const base = strip(text,fragmentsInClone(text));
    if (!desired || render(base,desired,merge).text !== text) throw ambiguous();
    return {text,contribution:undefined};
  }
  readNativeToml(original);
  return desired ? render(original,desired,merge) : {text:original,contribution:undefined};
}
