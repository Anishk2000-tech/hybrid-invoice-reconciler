#!/usr/bin/env node
import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Command } from 'commander';
import { z } from 'zod';
import {
  InvoiceExtractor,
  type BatchReconciliationItem,
  type FullReconciliationResult,
} from './extractor.js';
import { validateGstin } from './gstin.js';
import {
  HybridAIRouter,
  type CloudProviderId,
} from './router.js';
import {
  GoodsReceiptNoteSchema,
  PurchaseOrderSchema,
  type GoodsReceiptNote,
  type PurchaseOrder,
} from './schemas.js';

interface ReconcileCliOptions {
  invoice: string;
  po: string;
  grn?: string;
  localUrl?: string;
  localModel?: string;
  timeout?: string;
  skipLocal?: boolean;
  cloudOrder?: string;
  priceTolerance?: string;
  taxTolerance?: string;
  strictGstin?: boolean;
  json?: boolean;
  output?: string;
}

interface BatchCliOptions {
  manifest: string;
  concurrency?: string;
  localUrl?: string;
  localModel?: string;
  timeout?: string;
  skipLocal?: boolean;
  cloudOrder?: string;
  json?: boolean;
  output?: string;
}

const BatchManifestItemSchema = z.object({
  id: z.string().min(1).optional(),
  invoice: z.string().min(1),
  po: z.string().min(1),
  grn: z.string().min(1).optional(),
});

const BatchManifestSchema = z.array(BatchManifestItemSchema).min(1);

function useColor(): boolean {
  return process.stdout.isTTY === true && !process.env.NO_COLOR;
}

function colorize(text: string, ansiCode: string): string {
  return useColor() ? `\x1b[${ansiCode}m${text}\x1b[0m` : text;
}

function parseCloudOrderOption(raw?: string): CloudProviderId[] | undefined {
  if (!raw) return undefined;
  const parsed = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is CloudProviderId => s === 'groq' || s === 'deepinfra');
  return parsed.length > 0 ? parsed : undefined;
}

function parseNumberOption(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid numeric value for --${name}: "${raw}"`);
  }
  return num;
}

async function loadJsonFile<T>(filePath: string, schema: z.ZodType<T>, label: string): Promise<T> {
  const resolved = path.resolve(filePath);
  const raw = await readFile(resolved, 'utf8');
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse ${label} JSON at ${resolved}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const validated = schema.safeParse(json);
  if (!validated.success) {
    const details = validated.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid ${label} schema in ${resolved}: ${details}`);
  }
  return validated.data;
}

async function buildInvoiceInput(invoicePath: string): Promise<{
  invoicePdf?: string;
  invoiceText?: string;
}> {
  const resolved = path.resolve(invoicePath);
  const ext = path.extname(resolved).toLowerCase();
  if (ext === '.txt' || ext === '.md') {
    const invoiceText = await readFile(resolved, 'utf8');
    return { invoiceText };
  }
  return { invoicePdf: resolved };
}

function buildRouterFromOptions(opts: {
  localUrl?: string;
  localModel?: string;
  timeout?: string;
  skipLocal?: boolean;
  cloudOrder?: string;
  quiet?: boolean;
}): HybridAIRouter {
  const localTimeoutMs = parseNumberOption(opts.timeout, 'timeout');
  return new HybridAIRouter({
    localBaseUrl: opts.localUrl,
    localModel: opts.localModel,
    localTimeoutMs,
    skipLocal: opts.skipLocal,
    cloudOrder: parseCloudOrderOption(opts.cloudOrder),
    onFailover: opts.quiet
      ? undefined
      : ({ from, to, reason }) => {
          console.error(
            colorize(
              `[router] Failover ${from} -> ${to}: ${reason}`,
              '33',
            ),
          );
        },
  });
}

function formatHumanReport(result: FullReconciliationResult): string {
  const { extraction, reconciliation } = result;
  const { invoice, routerResult } = extraction;
  const lines: string[] = [];

  const statusBadge = reconciliation.matched
    ? colorize('MATCHED', '32;1')
    : colorize('DISCREPANCY DETECTED', '31;1');

  lines.push('');
  lines.push(`Invoice Reconciliation Report  [${statusBadge}]`);
  lines.push('='.repeat(72));
  lines.push(`Invoice #:      ${invoice.invoiceNumber} (${invoice.invoiceDate})`);
  lines.push(`PO #:           ${reconciliation.poNumber}`);
  if (reconciliation.grnNumber) {
    lines.push(`GRN #:          ${reconciliation.grnNumber}`);
  }
  lines.push(`3-Way Mode:     ${reconciliation.threeWayMode}`);
  lines.push(
    `AI Provider:    ${routerResult.providerUsed} (${routerResult.modelUsed}) | ${routerResult.latencyMs}ms${routerResult.failedOver ? ` [FAILOVER: ${routerResult.failoverReason}]` : ''}`,
  );
  lines.push(
    `GSTINs:         Vendor ${invoice.vendorGstin} (State ${reconciliation.vendorStateCode ?? '??'}) -> Buyer ${invoice.buyerGstin} (State ${reconciliation.recipientStateCode ?? '??'}) [${reconciliation.supplyType}]`,
  );

  lines.push('');
  lines.push('Line-Item 3-Way Match:');
  lines.push('-'.repeat(72));
  for (const lm of reconciliation.lineMatches) {
    const tag =
      lm.status === 'MATCHED'
        ? colorize('[OK]', '32')
        : colorize(`[${lm.status}]`, '31');
    const grnInfo =
      lm.grnAcceptedQty !== null ? ` | GRN Qty: ${lm.grnAcceptedQty}` : '';
    lines.push(
      `  ${tag} #${lm.invoiceLineIndex + 1} ${lm.description}`,
    );
    lines.push(
      `       HSN: ${lm.invoiceHsn} (PO: ${lm.poHsn ?? '-'}) | Qty: ${lm.invoiceQty} (PO: ${lm.poQty ?? '-'}${grnInfo}) | Unit: ${lm.invoiceUnitPrice} (PO: ${lm.poUnitPrice ?? '-'}) | Total: ${lm.invoiceLineTotal}`,
    );
  }

  lines.push('');
  lines.push('Totals & Tax Summary:');
  lines.push('-'.repeat(72));
  const t = reconciliation.totals;
  lines.push(
    `  Subtotal:     ${t.invoiceSubtotal.toFixed(2)} (Expected: ${t.expectedSubtotal.toFixed(2)})`,
  );
  lines.push(
    `  Taxes:        CGST ${t.invoiceCgst.toFixed(2)} | SGST ${t.invoiceSgst.toFixed(2)} | IGST ${t.invoiceIgst.toFixed(2)} | Cess ${t.invoiceCess.toFixed(2)}`,
  );
  lines.push(
    `  Total Tax:    ${t.invoiceTotalTax.toFixed(2)} (Expected: ${t.expectedTotalTax.toFixed(2)})`,
  );
  lines.push(
    `  Grand Total:  ${t.invoiceGrandTotal.toFixed(2)} (Expected: ${t.expectedGrandTotal.toFixed(2)}, Variance: ${t.grandTotalVariance >= 0 ? '+' : ''}${t.grandTotalVariance.toFixed(2)})`,
  );

  if (reconciliation.discrepancies.length > 0) {
    lines.push('');
    lines.push(
      `Discrepancies (${reconciliation.errorCount} error(s), ${reconciliation.warningCount} warning(s)):`,
    );
    lines.push('-'.repeat(72));
    for (const d of reconciliation.discrepancies) {
      const sev =
        d.severity === 'ERROR'
          ? colorize('ERROR', '31;1')
          : colorize('WARN ', '33');
      lines.push(`  [${sev}] ${d.code} (${d.field}): ${d.message}`);
    }
  } else {
    lines.push('');
    lines.push(colorize('No discrepancies found. Ready for AP approval.', '32'));
  }

  lines.push('');
  return lines.join('\n');
}

export function createCliProgram(): Command {
  const program = new Command();

  program
    .name('hybrid-invoice-reconciler')
    .description(
      'Deterministic vendor PDF invoice extractor and 3-way PO/GRN/GSTIN validator with hybrid local llama.cpp RPC + Groq/DeepInfra cloud failover.',
    )
    .version('1.0.0');

  program
    .command('reconcile')
    .description('Extract a vendor PDF invoice and run 3-way matching against a PO (and optional GRN).')
    .requiredOption('-i, --invoice <path>', 'Path to vendor invoice PDF (or .txt)')
    .requiredOption('-p, --po <path>', 'Path to Purchase Order JSON file')
    .option('-g, --grn <path>', 'Optional path to Goods Receipt Note JSON file')
    .option('--local-url <url>', 'Local llama.cpp RPC/server URL (default: http://127.0.0.1:8080/v1)')
    .option('--local-model <model>', 'Model identifier for local llama.cpp server')
    .option('--timeout <ms>', 'Local failover timeout in ms (default: 15000)')
    .option('--skip-local', 'Skip local llama.cpp server and route directly to cloud APIs')
    .option('--cloud-order <order>', 'Cloud failover order, e.g. "groq,deepinfra" or "deepinfra,groq"')
    .option('--price-tolerance <amount>', 'Allowed unit price tolerance (default: 0)')
    .option('--tax-tolerance <amount>', 'Allowed tax rounding tolerance (default: 0.05)')
    .option('--strict-gstin', 'Fail validation if GSTIN mod-36 check digit mismatches')
    .option('--json', 'Emit JSON report to stdout')
    .option('-o, --output <path>', 'Write JSON reconciliation report to file')
    .action(async (opts: ReconcileCliOptions) => {
      try {
        const po: PurchaseOrder = await loadJsonFile(opts.po, PurchaseOrderSchema, 'Purchase Order');
        const grn: GoodsReceiptNote | undefined = opts.grn
          ? await loadJsonFile(opts.grn, GoodsReceiptNoteSchema, 'Goods Receipt Note')
          : undefined;

        const router = buildRouterFromOptions({
          localUrl: opts.localUrl,
          localModel: opts.localModel,
          timeout: opts.timeout,
          skipLocal: opts.skipLocal,
          cloudOrder: opts.cloudOrder,
          quiet: opts.json,
        });

        const extractor = new InvoiceExtractor(router);
        const invoiceInput = await buildInvoiceInput(opts.invoice);

        const result = await extractor.reconcile({
          ...invoiceInput,
          po,
          grn,
          matchOptions: {
            unitPriceTolerance: parseNumberOption(opts.priceTolerance, 'price-tolerance'),
            taxTolerance: parseNumberOption(opts.taxTolerance, 'tax-tolerance'),
            strictGstinChecksum: opts.strictGstin ?? false,
          },
        });

        const payload = {
          matched: result.reconciliation.matched,
          status: result.reconciliation.status,
          totalPages: result.totalPages,
          provider: {
            providerUsed: result.extraction.routerResult.providerUsed,
            modelUsed: result.extraction.routerResult.modelUsed,
            failedOver: result.extraction.routerResult.failedOver,
            failoverReason: result.extraction.routerResult.failoverReason,
            latencyMs: result.extraction.routerResult.latencyMs,
            attempts: result.extraction.routerResult.attempts,
          },
          invoice: result.extraction.invoice,
          reconciliation: result.reconciliation,
        };

        if (opts.output) {
          await writeFile(path.resolve(opts.output), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        }

        if (opts.json) {
          console.log(JSON.stringify(payload, null, 2));
        } else {
          console.log(formatHumanReport(result));
        }

        process.exitCode = result.reconciliation.matched ? 0 : 2;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (opts.json) {
          console.error(JSON.stringify({ error: message }, null, 2));
        } else {
          console.error(colorize(`Error: ${message}`, '31;1'));
        }
        process.exitCode = 1;
      }
    });

  program
    .command('batch')
    .description('Run a batch of invoice reconciliations from a JSON manifest using hybrid local -> cloud routing.')
    .requiredOption('-m, --manifest <path>', 'Path to JSON array of { id?, invoice, po, grn? }')
    .option('-c, --concurrency <n>', 'Max concurrent jobs (default: 4)')
    .option('--local-url <url>', 'Local llama.cpp RPC/server URL')
    .option('--local-model <model>', 'Local model name')
    .option('--timeout <ms>', 'Local failover timeout in ms (default: 15000)')
    .option('--skip-local', 'Skip local server and route straight to cloud')
    .option('--cloud-order <order>', 'Cloud failover order')
    .option('--json', 'Emit JSON batch summary')
    .option('-o, --output <path>', 'Write JSON batch report to file')
    .action(async (opts: BatchCliOptions) => {
      try {
        const manifestDir = path.dirname(path.resolve(opts.manifest));
        const manifest = await loadJsonFile(opts.manifest, BatchManifestSchema, 'Batch Manifest');

        const items: BatchReconciliationItem[] = await Promise.all(
          manifest.map(async (entry, idx) => {
            const poPath = path.resolve(manifestDir, entry.po);
            const po = await loadJsonFile(poPath, PurchaseOrderSchema, `PO (${entry.po})`);
            const grn = entry.grn
              ? await loadJsonFile(
                  path.resolve(manifestDir, entry.grn),
                  GoodsReceiptNoteSchema,
                  `GRN (${entry.grn})`,
                )
              : undefined;
            const invoiceInput = await buildInvoiceInput(path.resolve(manifestDir, entry.invoice));
            return {
              id: entry.id ?? `job-${idx + 1}`,
              ...invoiceInput,
              po,
              grn,
            };
          }),
        );

        const router = buildRouterFromOptions({
          localUrl: opts.localUrl,
          localModel: opts.localModel,
          timeout: opts.timeout,
          skipLocal: opts.skipLocal,
          cloudOrder: opts.cloudOrder,
          quiet: opts.json,
        });

        const extractor = new InvoiceExtractor(router);
        const concurrency = parseNumberOption(opts.concurrency, 'concurrency') ?? 4;
        const batchOutput = await extractor.reconcileBatch(items, { concurrency });

        if (opts.output) {
          await writeFile(
            path.resolve(opts.output),
            `${JSON.stringify(batchOutput, null, 2)}\n`,
            'utf8',
          );
        }

        if (opts.json) {
          console.log(JSON.stringify(batchOutput, null, 2));
        } else {
          const s = batchOutput.summary;
          console.log(
            `\nBatch Summary: ${s.succeeded}/${s.total} succeeded | Matched: ${s.matchedCount} | Discrepancies: ${s.discrepancyCount} | Local: ${s.localCount} | Cloud Failovers: ${s.cloudFailoverCount} | ${s.totalLatencyMs}ms`,
          );
          for (const item of batchOutput.results) {
            if (item.ok) {
              console.log(
                `  [${item.result.reconciliation.status}] ${item.id} (${item.result.extraction.routerResult.providerUsed}) -> errors=${item.result.reconciliation.errorCount}`,
              );
            } else {
              console.log(`  [FAILED] ${item.id}: ${item.error.message}`);
            }
          }
        }

        if (batchOutput.summary.failed > 0) {
          process.exitCode = 1;
        } else if (batchOutput.summary.discrepancyCount > 0) {
          process.exitCode = 2;
        } else {
          process.exitCode = 0;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(colorize(`Error: ${message}`, '31;1'));
        process.exitCode = 1;
      }
    });

  program
    .command('validate-gstin <gstin>')
    .description('Validate an Indian 15-character GSTIN for format, state code, and mod-36 checksum.')
    .action((gstin: string) => {
      const result = validateGstin(gstin);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.isValid ? 0 : 2;
    });

  return program;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  (path.basename(process.argv[1]) === 'cli.ts' ||
    path.basename(process.argv[1]) === 'cli.js');

if (isEntrypoint) {
  await createCliProgram().parseAsync(process.argv);
}
