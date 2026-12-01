import { validateClaudePlan } from "../adapters/claude-workflows.ts";
import { renderWorkspace } from "../adapters/index.ts";
import { verifyNative, type HostReport } from "../adapters/verify.ts";
import { executeWorkspace, type Render, type RunOptions, type WorkspaceResult } from "../core/workspace.ts";

export type Result = WorkspaceResult<HostReport>;

export function runWorkspace(options: RunOptions, render: Render = renderWorkspace): Promise<Result> {
  return executeWorkspace(options, {render, validatePlan: validateClaudePlan, diagnose: verifyNative});
}
