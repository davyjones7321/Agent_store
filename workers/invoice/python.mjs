import { spawnSync } from "node:child_process";

const python = process.env.INVOICE_PYTHON ?? "python";
const args = process.argv.slice(2);
const check = args[0] === "--check";
const child = spawnSync(python, check
  ? ["-B", "-c", "import pathlib, sys; assert sys.version_info[:2] == (3, 13); [compile(p.read_bytes(), str(p), 'exec') for pattern in ('*.py', 'tests/*.py') for p in pathlib.Path('.').glob(pattern)]"]
  : ["-B", ...args], { stdio: "inherit" });
if (child.error) console.error(child.error.message);
process.exitCode = child.status ?? 1;
