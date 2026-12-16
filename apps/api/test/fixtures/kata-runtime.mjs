import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// A CLI stand-in that leaves a separate process running until the named guest is removed.
const [root, action, ...args] = process.argv.slice(2);
const name = action === "create" ? args[args.indexOf("--name") + 1] : args.at(-1);
assert.match(name, /^agent-store-invoice-[a-f0-9-]{36}$/);
const scratch = join(root, name);
if (action === "create") {
  for (const flag of ["--runtime=kata", "--network=none", "--read-only", "--cap-drop=ALL",
    "--pids-limit=64", "--log-driver=none", "--user=65532:65532"]) assert.ok(args.includes(flag));
  mkdirSync(scratch);
} else if (action === "start") {
  const input = readFileSync(0, "utf8");
  const marker = join(scratch, "previous-tenant");
  assert.ok(!existsSync(marker));
  if (input === "first tenant") {
    const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true, windowsHide: true, stdio: "ignore",
    });
    descendant.unref();
    writeFileSync(marker, String(descendant.pid));
    writeFileSync(join(root, "probe"), JSON.stringify({ scratch, pid: descendant.pid }));
    setInterval(() => {}, 1000);
  } else {
    assert.equal(input, "second tenant");
    console.log(JSON.stringify({ outcome: "unsupported", reason_codes: ["fresh_guest"] }));
  }
} else {
  assert.equal(action, "rm");
  if (existsSync(join(root, "fail-removal"))) process.exit(1);
  const marker = join(scratch, "previous-tenant");
  if (existsSync(marker)) {
    const pid = Number(readFileSync(marker, "utf8"));
    process.kill(pid, "SIGKILL");
    if (process.platform === "win32") {
      // Windows reports a process as live until the termination has completed.
      while (true) {
        try { process.kill(pid, 0); } catch (error) {
          if (error.code !== "ESRCH") throw error;
          break;
        }
        await delay(5);
      }
    }
  }
  rmSync(scratch, { recursive: true });
}
