import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";

const installed = resolve(".codex");
const harnessSource = existsSync(join(installed, "run-cycle.ps1")) ? installed : resolve("harness-staging");
if (harnessSource !== installed) {
  console.info("Testing harness-staging. Installation into .codex is pending.");
}

// Run the real Windows harness in a disposable checkout. The process PATH contains
// only the two test shims and Windows, so tests cannot launch a paid agent.
const mockClient = `
const fs = require("node:fs");
const [tool, ...args] = process.argv.slice(2);
const mode = process.env.CYCLE_TEST_MODE;
const record = (value) => fs.appendFileSync("events.jsonl", JSON.stringify(value) + "\\n");
if (tool === "pnpm") {
  record({ check: args[0] });
  console.log(args[0] + " checked");
  const fail = mode === "red" || (mode === "post-red" && fs.existsSync("optimizer-ran"));
  process.exit(args[0] === "test" && fail ? 2 : 0);
}
const prompt = fs.readFileSync(0, "utf8");
const role = /^# (Coder|Evaluator|Optimizer)/.exec(prompt)?.[1];
if (!role) process.exit(8);
record({ role, args, prompt });
const output = args[args.indexOf("--output-last-message") + 1];
let message = role + " handoff";
if (role === "Evaluator") {
  if (mode === "no-report") process.exit(0);
  if (mode === "cli-error") process.exit(19);
  const first = !fs.existsSync("evaluated");
  fs.writeFileSync("evaluated", "");
  const revise = mode === "exhaust" || (mode === "retry" && first);
  message = JSON.stringify({ verdict: revise ? "revise" : "pass", summary: "Examined checks",
    findings: revise ? ["Correct the receipt test"] : [] });
  if (mode === "malformed") message = '{"verdict":"pass"}';
}
if (role === "Optimizer") fs.writeFileSync("optimizer-ran", "");
fs.writeFileSync(output, message);
`;

function runCycle(t, mode, max = 3) {
  const temp = mkdtempSync(join(tmpdir(), "agent-store-cycle-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "repo with spaces");
  const harness = join(root, ".codex");
  mkdirSync(harness, { recursive: true });
  for (const name of ["agents", "run-cycle.ps1", "eval-report.schema.json"]) {
    cpSync(join(harnessSource, name), join(harness, name), { recursive: true });
  }
  const bin = join(temp, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "fake.cjs"), mockClient);
  for (const tool of ["codex", "pnpm"]) {
    writeFileSync(join(bin, tool + ".cmd"), `@"${process.execPath}" "%~dp0fake.cjs" ${tool} %*\r\n`);
  }
  const reportFile = join(harness, "eval-report.json");
  writeFileSync(reportFile, '{"verdict":"pass","summary":"stale","findings":[]}');
  const system32 = join(process.env.SystemRoot, "System32");
  const shell = join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
  const task = 'Verify ₹250 & Unicode in "quoted" input';
  const env = { ...process.env, CYCLE_TEST_MODE: mode };
  for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
  env.Path = [bin, system32, dirname(shell)].join(delimiter);
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", join(harness, "run-cycle.ps1"), "-Task", task, "-MaxIterations", String(max)], {
    cwd: temp, env, encoding: "utf8", timeout: 60_000, windowsHide: true,
  });
  assert.ifError(result.error);
  const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const latestManifestPath = join(root, ".codex", "evidence", "latest-manifest.json");
  return { status: result.status, diagnostic: result.stdout + result.stderr, task, root,
    report: existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : null,
    manifest: existsSync(latestManifestPath) ? JSON.parse(readFileSync(latestManifestPath, "utf8")) : null,
    roles: events.filter((event) => event.role), checks: events.filter((event) => event.check) };
}

test("revision reaches the next Coder, then a verified pass ends the loop", (t) => {
  const run = runCycle(t, "retry");
  assert.equal(run.status, 0, run.diagnostic);
  assert.deepEqual(run.roles.map((e) => e.role), ["Coder", "Evaluator", "Optimizer", "Coder", "Evaluator", "Optimizer"]);
  for (const { role, args, prompt } of run.roles) {
    assert.ok(prompt.includes(run.task));
    assert.equal(args[args.indexOf("--model") + 1], role === "Coder" ? "gpt-6.2-sol" : "gpt-6.2-astra");
    assert.equal(args[args.indexOf("--sandbox") + 1], role === "Evaluator" ? "read-only" : "workspace-write");
    assert.ok(args.includes("model_reasoning_effort=" + (role === "Coder" ? "medium" : "high")));
    assert.equal(args.includes("--output-schema"), role === "Evaluator");
  }
  assert.match(run.roles[1].prompt, /test checked/);
  assert.match(run.roles[3].prompt, /Correct the receipt test/);
  assert.match(run.roles[3].prompt, /Optimizer handoff/);
  assert.equal(run.report.iteration, 2);
  assert.equal(run.report.verdict, "pass");
  assert.deepEqual(run.checks.map((c) => c.check), Array(3).fill(["build", "test", "typecheck"]).flat());
  assert.ok(run.manifest);
  assert.equal(run.manifest.final_verdict, "pass");
  assert.equal(run.manifest.iterations_run, 2);
  assert.equal(run.manifest.models.coder, "gpt-6.2-sol (medium)");
  assert.ok(existsSync(join(run.manifest.evidence_dir, "iter-2", "coder-handoff.md")));
  assert.ok(existsSync(join(run.manifest.evidence_dir, "iter-2", "eval-report.json")));
  assert.ok(existsSync(join(run.manifest.evidence_dir, "iter-2", "post-optimizer-checks.json")));
});

test("three unsuccessful iterations stop with a nonzero exit", (t) => {
  const run = runCycle(t, "exhaust");
  assert.notEqual(run.status, 0);
  assert.equal(run.roles.length, 9, run.diagnostic);
  assert.equal(run.roles.at(-1).role, "Optimizer");
  assert.equal(run.report.verdict, "revise");
  assert.equal(run.report.iteration, 3);
});

for (const mode of ["red", "post-red"]) {
  test(mode + " test evidence overrides a model pass", (t) => {
    const run = runCycle(t, mode, 1);
    assert.notEqual(run.status, 0);
    assert.equal(run.report.verdict, "revise", run.diagnostic);
    assert.ok(run.report.findings.includes("pnpm test exited with code 2."));
    assert.equal(run.roles.at(-1).role, "Optimizer");
  });
}

for (const mode of ["malformed", "no-report", "cli-error"]) {
  test(mode + " stops before Optimizer and cannot reuse an old review", (t) => {
    const run = runCycle(t, mode);
    assert.notEqual(run.status, 0);
    assert.equal(run.report, null);
    assert.deepEqual(run.roles.map((e) => e.role), ["Coder", "Evaluator"]);
  });
}
