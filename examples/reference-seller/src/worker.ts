import { spawn } from "node:child_process";

/**
 * The environment a worker runs in: the seller's own, less every variable that names or holds the wallet key. A worker
 * reads text from buyers it does not know, so it is never handed what pays for grades.
 */
export function workerEnv(env: NodeJS.ProcessEnv, key?: string): NodeJS.ProcessEnv {
  const secret = key?.replace(/^0x/i, "").toLowerCase();
  // Windows matches variable names in any case.
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => !/^seller_key/i.test(name) && !(secret && value?.toLowerCase().includes(secret))));
}

/** A worker that is any command: it reads the job on stdin and prints the delivery. */
export function commandWorker(command: string, options: { key?: string; timeoutMs?: number } = {}): (prompt: string) => Promise<string> {
  const env = workerEnv(process.env, options.key);
  return (prompt) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, { shell: true, timeout: options.timeoutMs ?? 10 * 60_000, env });
      let out = "";
      let err = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
      child.on("error", reject);
      child.on("close", (code, signal) => {
        if (code === 0) return resolve(out);
        const said = err.trim().split("\n").at(-1);
        reject(new Error(`The worker ${signal ? `was stopped by ${signal}` : `exited with ${code}`}${said ? `: ${said}` : "."}`));
      });
      // A command may exit without reading the job; its exit code is what counts.
      child.stdin.on("error", () => {});
      child.stdin.end(prompt);
    });
}
