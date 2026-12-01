import { createInterface } from "node:readline";

const latest = "2025-11-25";
const supported = new Set([latest, "2025-06-18"]);
const input = createInterface({ input: process.stdin });
let initialized = false;
let ready = false;
for await (const line of input) {
  const { id, method, params } = JSON.parse(line);
  if (method === "notifications/initialized") { ready = initialized; continue; }
  let result;
  if (method === "initialize" && typeof params?.protocolVersion === "string") {
    const protocolVersion = supported.has(params.protocolVersion) ? params.protocolVersion : latest;
    initialized = true;
    ready = false;
    result = { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "repo-pattern-echo", version: "1.0.0" } };
  } else if (ready && method === "tools/list") {
    result = { tools: [{ name: "echo", description: "Return supplied text.", inputSchema: { type:"object", properties:{ text:{ type:"string" } }, required:["text"] }, annotations:{readOnlyHint:true} }] };
  } else if (ready && method === "tools/call" && params.name === "echo" && typeof params.arguments?.text === "string") {
    result = { content:[{ type:"text", text:params.arguments.text }] };
  }
  process.stdout.write(JSON.stringify(result ? {jsonrpc:"2.0",id,result} : {jsonrpc:"2.0",id,error:{code:-32601,message:"Unknown or uninitialized method"}}) + "\n");
}
