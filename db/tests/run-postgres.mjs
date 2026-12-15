import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createContractAjv, FAILURE_OUTCOMES, mcpToolsV1, restSchemasV1, validateRunReceiptV1,
} from "../../packages/shared/dist/index.js";

const host = "127.0.0.1";
const user = "agent_store_test";
const database = "agent_store_test";
const dbRoot = fileURLToPath(new URL("../", import.meta.url));
const bin = process.env.POSTGRES_BIN && resolve(process.env.POSTGRES_BIN);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)));
const apiTests = process.argv[2] === "--api";

function run(program, args, password, captureOutput = false) {
  const executable = bin ? join(bin, program + (process.platform === "win32" ? ".exe" : "")) : program;
  const { status, error, signal, stdout } = spawnSync(executable, args, {
    stdio: ["inherit", captureOutput ? "pipe" : "inherit", "inherit"],
    encoding: "utf8",
    env: password ? { ...env, PGPASSWORD: password } : env,
  });
  if (error?.code === "ENOENT") {
    throw new Error(`Cannot find ${program}. Put PostgreSQL server and client binaries on PATH or set POSTGRES_BIN.`);
  }
  if (error) throw error;
  if (captureOutput) process.stdout.write(stdout);
  if (status !== 0) throw new Error(`${program} failed (${signal ?? `exit ${status}`})`);
  return stdout;
}

function verifyWireFixture(output) {
  const fixtures = [...output.matchAll(/^v1 wire fixture (.+)$/gm)];
  assert.equal(fixtures.length, 1, "expected one stored v1 wire fixture");
  const { receipt, submission, invoice_run_id } = JSON.parse(fixtures[0][1]);
  const { tool_id, idempotency_key, ...body } = submission;
  const ajv = createContractAjv();
  const validMcpCommand = ajv.compile(mcpToolsV1.call_tool.inputSchema);
  assert.equal(ajv.compile(restSchemasV1.idempotencyKey)(idempotency_key), true);
  assert.equal(ajv.compile(restSchemasV1.submitInvoice)(body), true);
  assert.equal(validMcpCommand({ op: "submit", tool_id, idempotency_key, ...body }), true);
  assert.equal(ajv.compile(restSchemasV1.resourceId)(invoice_run_id), true);
  assert.equal(validMcpCommand({ op: "status", run_id: invoice_run_id }), true);
  assert.deepEqual(receipt.reason_codes, ["provider_error", "source_conflict"]);
  assert.equal(validateRunReceiptV1(receipt), true);
  assert.equal(ajv.compile(mcpToolsV1.call_tool.outputSchema)(receipt), true);
}

async function getPort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once("error", reject).listen(0, host, resolve));
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

const tempRoot = realpathSync(tmpdir());
const cluster = mkdtempSync(join(tempRoot, "agent-store-postgres-"));
const data = join(cluster, "data");
const log = join(cluster, "postgres.log");

try {
  const password = randomBytes(32).toString("hex");
  const passwordFile = join(cluster, "password");
  writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 });
  run("initdb", ["-D", data, "-U", user, "--auth=scram-sha-256", `--pwfile=${passwordFile}`,
    "--encoding=UTF8", "--no-locale"]);
  rmSync(passwordFile);
  const port = await getPort();
  run("pg_ctl", ["-D", data, "-l", log, "-o", `-h ${host} -p ${port} -c unix_socket_directories=`,
    "-w", "-t", "20", "start"]);

  const psql = ["-X", "-w", "-v", "ON_ERROR_STOP=1", "-h", host, "-p", String(port), "-U", user];
  run("psql", [...psql, "-d", "postgres", "-c", `CREATE DATABASE ${database}`], password);
  for (const folder of apiTests ? ["migrations"] : ["migrations", "tests"]) {
    const directory = join(dbRoot, folder);
    const files = readdirSync(directory).filter(file => file.endsWith(".sql")).sort();
    if (files.length === 0) throw new Error(`No SQL files found in ${directory}`);
    for (const file of files) {
      console.log(`PostgreSQL ${folder}/${file}`);
      const wireFixture = folder === "tests" && file === "001_initial.sql";
      const output = run("psql", [...psql, "-d", database, "-f", join(directory, file)], password, wireFixture);
      if (wireFixture) verifyWireFixture(output);
    }
  }
  if (apiTests) {
    const result = spawnSync(process.execPath, ["--test", join(dbRoot, "../apps/api/test/integration.test.mjs")], {
      stdio: "inherit",
      env: { ...env, PGHOST: host, PGPORT: String(port), PGUSER: user, PGDATABASE: database, PGPASSWORD: password },
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, "API integration tests failed");
  } else {
    console.log("PostgreSQL v1 terminal outcome compatibility");
    const outcomes = run("psql", [...psql, "-d", database, "-At", "-c",
      "SELECT to_json(enum_range(NULL::run_outcome_v1))"], password, true);
    assert.deepEqual(JSON.parse(outcomes).sort(), ["accepted", "timed_out", ...FAILURE_OUTCOMES].sort());
  }
} catch (error) {
  console.error(error.message);
  try { console.error(readFileSync(log, "utf8")); } catch (logError) {
    if (logError.code !== "ENOENT") console.error(logError.message);
  }
  process.exitCode = 1;
} finally {
  if (existsSync(join(data, "postmaster.pid"))) {
    run("pg_ctl", ["-D", data, "-w", "-t", "20", "-m", "fast", "stop"]);
  }
  if (dirname(realpathSync(cluster)) !== tempRoot) throw new Error(`Unexpected PostgreSQL cluster path ${cluster}`);
  rmSync(cluster, { recursive: true, force: true });
}
