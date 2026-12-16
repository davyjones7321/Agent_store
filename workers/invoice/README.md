# Offline GST invoice worker

Use Python 3.13. Install the pinned requirements in the interpreter used for the worker and the root gates. Set `INVOICE_PYTHON` to its absolute path if `python` on PATH selects a different interpreter. Set `INVOICE_TESSDATA` to the directory containing the pinned English weights for the OCR tests. The worker verifies the weights by SHA-256 before OCR. [Tesseract tessdata_fast 4.1.0 English weights](https://github.com/tesseract-ocr/tessdata_fast/blob/4.1.0/eng.traineddata)

```powershell
node workers/invoice/python.mjs -m pip install --only-binary=:all: -r workers/invoice/requirements.txt
pnpm --filter @agent-store/invoice-worker test
```

The worker receives the declared media type and authorised page count as positional arguments. It reads the input over stdin and writes one UTF-8 JSON completion to stdout. The Kata adapter also supplies the exact input length with `--byte-length`. The worker processes one document and exits. The deterministic mapper supports explicit supplier and buyer labels, item blocks and labelled totals. See [the fabricated layout](tests/fixtures.py) for the supported labels.

On the Linux coordinator host, register the Kata microVM runtime as `kata` in Docker and enable guest seccomp in the Kata configuration. Build [the worker image](Dockerfile) from this directory with a digest-pinned Python 3.13 base supplied as `PYTHON_IMAGE` and the pinned `eng.traineddata` in the build context. Preload the resulting image by digest on the coordinator host. Set `INVOICE_KATA_DOCKER` to the absolute Docker executable and `INVOICE_KATA_IMAGE` to the repository name and image digest. The coordinator uses the local daemon. Only the coordinator can access its socket. Each extraction and reference execution gets a fresh guest with networking disabled and a bounded private tmpfs. The coordinator checks required evidence paths and compares the candidate to a deterministic replay of the sealed source, including values, locations, checks and the physical page count. A cleanup failure quarantines the launcher for that API process. Inspect and remove any stranded guests labelled `org.agent-store.worker=invoice` before restarting the service.

The custom adapter interface uses `APPROVED_INVOICE_ADAPTER` to load an absolute host-module path. That module supplies `verify` and either supplies `dispatch` or pairs with `APPROVED_INVOICE_WORKER_LAUNCHER` and `APPROVED_INVOICE_WORKER_ARGS`. Custom integrations own their own process-tree and scratch lifecycle. See the [pilot worker isolation requirements](../../evaluation-and-spec-1.md#7-worker-isolation-and-adversarial-inputs).

For the live isolation release test, build `tests/kata-probe.Dockerfile` from this directory with the same `PYTHON_IMAGE` build argument. Preload the probe image by digest on an isolated release-test host and set `INVOICE_KATA_PROBE_IMAGE` alongside `INVOICE_KATA_DOCKER` when running the API tests. The probe confirms a descendant runs before timeout, the old guest is removed and the next guest cannot see the scratch marker.
