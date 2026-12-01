import type { SourcePin } from "../core/model.ts";

export interface PackOptions {
  offline: boolean;
  sharedCodexRules?: boolean;
  eccRevision?: string;
  lockedSources?: SourcePin[];
  update?: { pack?: string; revision?: string };
  inspectTree?: (pin: SourcePin, tree: import("./git-tree.ts").Inventory) => void;
  rememberPack?: (path: string, bytes: Buffer) => void;
}

export function selectGitPin(catalog: SourcePin, options: PackOptions): SourcePin {
  const previous = options.lockedSources?.find(pin => pin.name === catalog.name);
  if (previous && previous.source !== catalog.source) throw new Error("Unexpected source URL in lock for " + catalog.name);
  const update = options.update && (!options.update.pack || options.update.pack === catalog.name);
  const revision = update ? options.update?.revision ?? catalog.revision : previous?.revision ?? catalog.revision;
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Expected a full Git commit for " + catalog.name);
  return { ...catalog, revision };
}
