# hybrid-invoice-reconciler

Deterministic vendor PDF invoice extraction and 3-way Purchase Order / GRN / GSTIN reconciliation in TypeScript, powered by a hybrid OpenAI-compatible AI router targeting a local `llama.cpp` RPC server first with automatic 15-second timeout failover to Groq and DeepInfra.

## Key Features

- **Deterministic Structured Extraction (`src/extractor.ts`)**: Extracts text from vendor PDFs via `unpdf` and queries LLMs with `temperature: 0.0`, `seed: 42`, and strict `json_schema` output (`INVOICE_JSON_SCHEMA`) validated at runtime with Zod v4 (`ExtractedInvoiceSchema`).
- **3-Way Matching Validator**: Reconciles **Vendor Invoice ↔ Purchase Order ↔ Goods Receipt Note (optional)** & **Statutory GST Rules**:
  - **GSTIN & State-Code Validation (`src/gstin.ts`)**: Validates 15-character format, all official Indian GST state codes (`01`–`38`, `97`, `99`), mod-36 check digits, counterparty equality against the PO, and intra-state (`CGST + SGST` equal split) vs inter-state (`IGST`) tax regimes.
  - **Line-Item Matching**: Checks HSN/SAC codes, unit prices (configurable tolerance), billed vs PO ordered quantities, billed vs GRN accepted quantities, line GST rates, and line arithmetic.
  - **Totals & Tax Verification**: Verifies line-sum subtotal, `CGST + SGST + IGST + Cess` totals, PO-derived expected GST, and grand total variance.
- **Hybrid Local-First AI Router (`src/router.ts`)**:
  - Routes single and concurrent batch jobs (`runBatch`) to a local `llama.cpp` server / RPC cluster (`http://127.0.0.1:8080/v1`) first.
  - Enforces a strict `15,000 ms` timeout (via `AbortController`) and automatically fails over on timeout, connection error, or `5xx`/`429` responses to **Groq** and **DeepInfra** OpenAI-compatible APIs.
- **Developer-Ready CLI (`src/cli.ts`)**: Run single invoice reconciliations, batch manifests, or offline GSTIN checks directly via `npx tsx`.

---

## Architecture

```mermaid
flowchart TD
    PDF["Vendor Invoice (.pdf / .txt)"] -->|"extractTextFromPdf (unpdf)"| TEXT["Raw Invoice Text"]
    TEXT -->|"temperature: 0.0 + strict json_schema"| ROUTER["HybridAIRouter"]

    ROUTER -->|"1. Try Local First (15s timeout)"| LOCAL["Local llama.cpp RPC Server<br/>http://127.0.0.1:8080/v1"]
    LOCAL -->|"Success"| ZOD["Zod Strict Schema Validator"]
    LOCAL -->|"Timeout >= 15s / Connection Error / 5xx"| GROQ["Cloud Failover 1: Groq API<br/>https://api.groq.com/openai/v1"]
    GROQ -->|"Success"| ZOD
    GROQ -->|"Error / Unavailable"| DEEP["Cloud Failover 2: DeepInfra API<br/>https://api.deepinfra.com/v1/openai"]
    DEEP -->|"Success"| ZOD

    ZOD -->|"ExtractedInvoice JSON"| MATCH["validateThreeWayMatch()"]
    PO["Purchase Order (po.json)"] --> MATCH
    GRN["Optional GRN (grn.json)"] --> MATCH
    GST["GSTIN & State-Code Rules"] --> MATCH

    MATCH --> REPORT["ReconciliationReport<br/>MATCHED (exit 0) / DISCREPANCY (exit 2)"]
```

---

## Quick Start

### 1. Prerequisites

- **Node.js** `>= 20.0.0` (tested on Node v26)
- Optional local inference: [`llama.cpp`](https://github.com/ggml-org/llama.cpp) `llama-server` (with optional `--rpc` worker nodes)
- Optional cloud failover keys: [Groq](https://console.groq.com/) and/or [DeepInfra](https://deepinfra.com/)

### 2. Install Dependencies

```bash
npm install
cp .env.example .env
```

Edit `.env` to add your cloud fallback API keys (and customize your local model/URL if needed):

```dotenv
LLAMA_RPC_URL=http://127.0.0.1:8080/v1
LLAMA_MODEL=qwen2.5-14b-instruct
LOCAL_TIMEOUT_MS=15000

GROQ_API_KEY=gsk_...
DEEPINFRA_API_KEY=...
```

### 3. Start Your Local `llama.cpp` Server (Optional)

Single local node:

```bash
llama-server -m ./models/qwen2.5-14b-instruct-q4_k_m.gguf --host 127.0.0.1 --port 8080
```

Or distributed across `llama.cpp` RPC workers:

```bash
# On worker node(s):
rpc-server --host 0.0.0.0 --port 50052

# On coordinator node:
llama-server -m ./models/qwen2.5-32b-instruct-q4_k_m.gguf --rpc 192.168.1.10:50052 --host 127.0.0.1 --port 8080
```

If the local server is offline or takes longer than 15 seconds, `HybridAIRouter` automatically fails over to Groq and/or DeepInfra.

### 4. Run Your First Reconciliation

A runnable sample PO, GRN, and generated PDF invoice are included under `examples/`:

```bash
npx tsx src/cli.ts reconcile --invoice examples/sample-invoice.pdf --po examples/po.json
```

With full 3-way Goods Receipt Note (`GRN`) matching:

```bash
npx tsx src/cli.ts reconcile \
  --invoice examples/sample-invoice.pdf \
  --po examples/po.json \
  --grn examples/grn.json
```

---

## CLI Usage

### `reconcile`

Reconcile a vendor PDF (or `.txt`) invoice against a Purchase Order JSON file:

```bash
npx tsx src/cli.ts reconcile --invoice sample.pdf --po po.json
```

Common options:

```bash
# Emit machine-readable JSON for CI/CD or ERP webhooks and write a report file
npx tsx src/cli.ts reconcile \
  --invoice examples/sample-invoice.pdf \
  --po examples/po.json \
  --grn examples/grn.json \
  --json \
  --output report.json

# Customize local llama.cpp endpoint and timeout (ms)
npx tsx src/cli.ts reconcile \
  --invoice examples/sample-invoice.pdf \
  --po examples/po.json \
  --local-url http://127.0.0.1:8080/v1 \
  --timeout 15000

# Skip local inference and route directly to DeepInfra then Groq
npx tsx src/cli.ts reconcile \
  --invoice examples/sample-invoice.pdf \
  --po examples/po.json \
  --skip-local \
  --cloud-order deepinfra,groq

# Enforce strict mod-36 GSTIN check-digit validation and allow ₹0.50 rounding tolerance
npx tsx src/cli.ts reconcile \
  --invoice examples/sample-invoice.pdf \
  --po examples/po.json \
  --strict-gstin \
  --price-tolerance 0.5 \
  --tax-tolerance 1.0
```

#### CLI Exit Codes

| Exit Code | Meaning |
| --- | --- |
| `0` | Reconciliation `MATCHED` (`errorCount === 0`) or GSTIN valid |
| `2` | Reconciliation found `DISCREPANCY` items (`errorCount > 0`) or invalid GSTIN |
| `1` | Runtime, file parsing, extraction, or all-provider failure |

### `batch`

Process a manifest of invoices concurrently (`--concurrency`, default `4`):

```bash
npx tsx src/cli.ts batch --manifest jobs.json --concurrency 4 --json
```

Where `jobs.json` is an array of entries:

```json
[
  {
    "id": "batch-001",
    "invoice": "./invoices/inv-001.pdf",
    "po": "./pos/po-001.json",
    "grn": "./grns/grn-001.json"
  }
]
```

### `validate-gstin`

Validate an Indian GSTIN locally without invoking any LLM:

```bash
npx tsx src/cli.ts validate-gstin 29AABCU9603R1ZJ
```

---

## Programmatic TypeScript API

```ts
import { readFile } from 'node:fs/promises';
import {
  HybridAIRouter,
  InvoiceExtractor,
  PurchaseOrderSchema,
  validateGstin,
} from 'hybrid-invoice-reconciler';

// 1. Configure hybrid local -> cloud router
const router = new HybridAIRouter({
  localBaseUrl: 'http://127.0.0.1:8080/v1',
  localTimeoutMs: 15_000,
  cloudOrder: ['groq', 'deepinfra'],
  groq: { apiKey: process.env.GROQ_API_KEY },
  deepinfra: { apiKey: process.env.DEEPINFRA_API_KEY },
  onFailover: ({ from, to, reason }) => {
    console.warn(`Failover ${from} -> ${to}: ${reason}`);
  },
});

// 2. Extract and run 3-way matching on a vendor PDF invoice
const extractor = new InvoiceExtractor(router);
const po = PurchaseOrderSchema.parse(
  JSON.parse(await readFile('./examples/po.json', 'utf8')),
);

const { extraction, reconciliation } = await extractor.reconcile({
  invoicePdf: './examples/sample-invoice.pdf',
  po,
  matchOptions: {
    unitPriceTolerance: 0,
    taxTolerance: 0.05,
    strictGstinChecksum: true,
  },
});

console.log('Provider used:', extraction.routerResult.providerUsed);
console.log('Matched:', reconciliation.matched);
console.log('Discrepancies:', reconciliation.discrepancies);

// 3. Standalone GSTIN validation
const gstCheck = validateGstin('29AABCU9603R1ZJ');
console.log(gstCheck.stateCode, gstCheck.stateName, gstCheck.isValid);
```

---

## Configuration Options

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `LLAMA_RPC_URL` | `http://127.0.0.1:8080/v1` | OpenAI-compatible base URL for local `llama.cpp` server / RPC coordinator |
| `LLAMA_MODEL` | `local-model` | Model identifier sent to the local `llama.cpp` server |
| `LLAMA_RPC_API_KEY` | *(unset)* | Optional Bearer token if local server enforces auth |
| `LOCAL_TIMEOUT_MS` | `15000` | Timeout in milliseconds before automatic cloud failover |
| `CLOUD_TIMEOUT_MS` | `30000` | Request timeout in milliseconds for cloud fallback providers |
| `CLOUD_PROVIDER_ORDER` | `groq,deepinfra` | Comma-separated cloud fallback order (`groq,deepinfra` or `deepinfra,groq`) |
| `GROQ_API_KEY` | *(unset)* | API key for Groq OpenAI-compatible failover |
| `GROQ_MODEL` | `llama-3.3-70b-versatile` | Model used on Groq failover |
| `GROQ_BASE_URL` | `https://api.groq.com/openai/v1` | Groq OpenAI-compatible endpoint base URL |
| `DEEPINFRA_API_KEY` | *(unset)* | API key for DeepInfra OpenAI-compatible failover |
| `DEEPINFRA_MODEL` | `meta-llama/Llama-3.3-70B-Instruct` | Model used on DeepInfra failover |
| `DEEPINFRA_BASE_URL` | `https://api.deepinfra.com/v1/openai` | DeepInfra OpenAI-compatible endpoint base URL |

---

## Discrepancy Codes

`validateThreeWayMatch` produces structured discrepancy records with `ERROR` or `WARNING` severity:

- **GSTIN & Tax Regime**: `INVALID_GSTIN_STATE_CODE`, `INVALID_VENDOR_GSTIN`, `INVALID_BUYER_GSTIN`, `GSTIN_CHECKSUM_MISMATCH`, `VENDOR_GSTIN_MISMATCH`, `BUYER_GSTIN_MISMATCH`, `TAX_REGIME_MISMATCH`, `CGST_SGST_SPLIT_MISMATCH`
- **Line Items & 3-Way Quantities**: `HSN_MISMATCH`, `PRICE_MISMATCH`, `QUANTITY_EXCEEDS_PO`, `QUANTITY_EXCEEDS_GRN`, `PARTIAL_QUANTITY_BILLED`, `UNEXPECTED_LINE_ITEM`, `MISSING_PO_LINE_ITEM`, `LINE_TOTAL_ARITHMETIC_MISMATCH`, `TAX_RATE_MISMATCH`
- **Document & Totals**: `PO_NUMBER_MISMATCH`, `CURRENCY_MISMATCH`, `SUBTOTAL_MISMATCH`, `TAX_SUM_MISMATCH`, `TAX_TOTAL_MISMATCH`, `GRAND_TOTAL_MISMATCH`

---

## Development & Testing

```bash
# Type-check with TypeScript
npm run typecheck

# Compile library & CLI to dist/
npm run build

# Run Vitest unit test suite (price mismatches, GSTIN state codes, 15s failover)
npm test
```

### Project Structure

```text
hybrid-invoice-reconciler/
├── src/
│   ├── cli.ts         # CLI commands: reconcile, batch, validate-gstin
│   ├── extractor.ts   # PDF text extraction, temperature=0.0 JSON extraction, 3-way matcher
│   ├── gstin.ts       # Indian GSTIN state-code lookup, mod-36 checksum & supply-type checks
│   ├── index.ts       # Public library exports
│   ├── router.ts      # Local llama.cpp RPC + 15s timeout Groq/DeepInfra hybrid router
│   └── schemas.ts     # Strict Zod v4 schemas & generated JSON Schema for LLM extraction
├── tests/
│   └── reconciler.test.ts
├── examples/
│   ├── generate-sample.ts
│   ├── grn.json
│   ├── po.json
│   └── sample-invoice.pdf
├── .env.example
├── package.json
└── tsconfig.json
```

## License

[MIT](LICENSE)
