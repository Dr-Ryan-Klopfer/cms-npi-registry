import { spawn } from "node:child_process";
import readline from "node:readline";

export function startServer(serverPath, env = {}) {
  const child = spawn(process.execPath, [serverPath], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let nextId = 1;
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p(msg); }
  });
  const request = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  const call = async (name, args) => {
    const r = await request("tools/call", { name, arguments: args });
    if (r.error) throw new Error(JSON.stringify(r.error));
    return { isError: r.result.isError, text: r.result.content?.[0]?.text, data: r.result.structuredContent };
  };
  const stop = () => { child.stdin.end(); };
  return { request, notify, call, stop, stderr: () => stderr, child };
}
