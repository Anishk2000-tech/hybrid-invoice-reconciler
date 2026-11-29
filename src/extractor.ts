import { readFile } from 'node:fs/promises';
import { extractText } from 'unpdf';
import {
  GST_STATE_CODES,
  determineSupplyType,
  extractStateCode,
  normalizeGstin,
  validateGstin,
} from './gstin.js';
import type { BatchOptions } from './router.js';
import {
  HybridAIRouter,
  type HybridRouterConfig,
  type RouterCompletionResult,
} from './router.js';
import {
  type Discrepancy,
  type ExtractedInvoice,
  ExtractedInvoiceSchema,
  type ExtractedLineItem,
  type GoodsReceiptLineItem,
  type GoodsReceiptNote,
  GoodsReceiptNoteSchema,
  INVOICE_JSON_SCHEMA,
  type LineMatchSummary,
  type PurchaseOrder,
  type PurchaseOrderLineItem,
  PurchaseOrderSchema,
  type ReconciliationReport,
} from './schemas.js';

export interface PdfTextResult {
  text: string;
  totalPages: number;
}

export interface InvoiceExtractionResult {
  invoice: ExtractedInvoice;
  routerResult: RouterCompletionResult;
  rawTextLength: number;
}

export interface ThreeWayMatchOptions {
  /** Optional Goods Receipt Note for full PO <-> GRN <-> Invoice 3-way verification. */
  grn?: GoodsReceiptNote;
  /** Maximum allowed unit price variance before flagging PRICE_MISMATCH (default: 0). */
  unitPriceTolerance?: number;
  /** Maximum allowed tax rounding variance in currency units (default: 0.05). */
  taxTolerance?: number;
  /** Maximum allowed subtotal / grand-total rounding variance (default: 0.05). */
  subtotalTolerance?: number;
  /** Promote GSTIN mod-36 check-digit mismatches from WARNING to ERROR (default: false). */
  strictGstinChecksum?: boolean;
  /** Allow billed quantity below PO ordered quantity with a WARNING instead of ERROR (default: true). */
  allowPartialBilling?: boolean;
}

export interface ReconcileInvoiceInput {
  /** Path to vendor PDF invoice, raw PDF bytes, or pre-extracted text via `invoiceText`. */
  invoicePdf?: string | Uint8Array | Buffer;
  /** Pre-extracted invoice text (bypasses PDF parsing when already extracted). */
  invoiceText?: string;
  /** Authoritative Purchase Order object. */
  po: PurchaseOrder;
  /** Optional Goods Receipt Note object. */
  grn?: GoodsReceiptNote;
  /** Validation tolerances and flags. */
  matchOptions?: Omit<ThreeWayMatchOptions, 'grn'>;
}

export interface FullReconciliationResult {
  extraction: InvoiceExtractionResult;
  reconciliation: ReconciliationReport;
  totalPages: number | null;
}

export interface BatchReconciliationItem extends ReconcileInvoiceInput {
  id: string;
}

export type BatchReconciliationResultItem =
  | {
      id: string;
      ok: true;
      result: FullReconciliationResult;
    }
  | {
      id: string;
      ok: false;
      error: Error;
    };

export interface BatchReconciliationOutput {
  results: BatchReconciliationResultItem[];
  summary: {
    total: number;
    succeeded: number;
    failed: number;
    matchedCount: number;
    discrepancyCount: number;
    localCount: number;
    cloudFailoverCount: number;
    totalLatencyMs: number;
  };
}

export class InvoiceExtractionError extends Error {
  readonly details?: unknown;

  constructor(message: string, details?: unknown) {
    super(message);
    this.name = 'InvoiceExtractionError';
    this.details = details;
  }
}

const EXTRACTION_SYSTEM_PROMPT = [
  'You are a deterministic financial document extraction engine.',
  'Extract structured JSON from the provided vendor invoice text.',
  'Rules:',
  '1. Return ONLY valid JSON matching the requested schema. Do not include markdown fences or commentary.',
  '2. Preserve exact GSTIN strings (15 characters), HSN/SAC codes, quantities, unit prices, and tax amounts.',
  '3. Use numeric values (not formatted currency strings) for all prices, quantities, rates, and taxes.',
  '4. Set missing optional scalar fields to null; set missing tax components (cgst, sgst, igst, cess, roundOff) to 0.',
].join('\n');

function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function normalizeCode(value: string | null | undefined): string {
  return (value ?? '').trim().toUpperCase().replace(/\s+/g, '');
}

function normalizeDescription(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]) {
    return fenceMatch[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

/**
 * Extracts plain text from a vendor PDF invoice given a file path or raw bytes.
 */
export async function extractTextFromPdf(
  input: string | Uint8Array | Buffer,
): Promise<PdfTextResult> {
  const rawBytes =
    typeof input === 'string'
      ? new Uint8Array(await readFile(input))
      : input instanceof Uint8Array
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : new Uint8Array(input);

  const parsed = await extractText(rawBytes, { mergePages: true });
  const text = parsed.text.trim();

  if (text.length === 0) {
    throw new InvoiceExtractionError(
      'Extracted PDF text is empty. The PDF may be scanned/image-only without an embedded text layer.',
    );
  }

  return {
    text,
    totalPages: parsed.totalPages,
  };
}

/**
 * Deterministic extractor and 3-way validator backed by `HybridAIRouter`.
 */
export class InvoiceExtractor {
  private readonly router: HybridAIRouter;

  constructor(routerOrConfig?: HybridAIRouter | HybridRouterConfig) {
    this.router =
      routerOrConfig instanceof HybridAIRouter
        ? routerOrConfig
        : new HybridAIRouter(routerOrConfig);
  }

  getRouter(): HybridAIRouter {
    return this.router;
  }

  /**
   * Calls the hybrid router with `temperature: 0.0` and strict JSON schema enforcement,
   * then validates the parsed response against `ExtractedInvoiceSchema`.
   */
  async extractFromText(invoiceText: string): Promise<InvoiceExtractionResult> {
    const trimmedText = invoiceText.trim();
    if (trimmedText.length === 0) {
      throw new InvoiceExtractionError('Cannot extract invoice from empty text.');
    }

    const routerResult = await this.router.complete({
      temperature: 0.0,
      seed: 42,
      responseFormat: {
        type: 'json_schema',
        json_schema: {
          name: 'extracted_invoice',
          strict: true,
          schema: INVOICE_JSON_SCHEMA,
        },
      },
      messages: [
        {
          role: 'system',
          content: EXTRACTION_SYSTEM_PROMPT,
        },
        {
          role: 'user',
          content: `Extract all invoice fields and line items from this vendor invoice text:\n\n${trimmedText}`,
        },
      ],
    });

    const jsonCandidate = stripJsonCodeFences(routerResult.content);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(jsonCandidate);
    } catch (err) {
      throw new InvoiceExtractionError(
        `Model (${routerResult.providerUsed}) returned invalid JSON: ${
          err instanceof Error ? err.message : String(err)
        }`,
        { rawContent: routerResult.content, routerResult },
      );
    }

    const validated = ExtractedInvoiceSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new InvoiceExtractionError(
        `Extracted JSON failed strict invoice schema validation: ${validated.error.issues
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')}`,
        { issues: validated.error.issues, parsedJson, routerResult },
      );
    }

    const normalizedInvoice: ExtractedInvoice = {
      ...validated.data,
      vendorGstin: normalizeGstin(validated.data.vendorGstin),
      buyerGstin: normalizeGstin(validated.data.buyerGstin),
      currency: validated.data.currency.trim().toUpperCase(),
      lineItems: validated.data.lineItems.map((item) => ({
        ...item,
        hsnCode: normalizeCode(item.hsnCode),
        sku: item.sku ? normalizeCode(item.sku) : null,
      })),
    };

    return {
      invoice: normalizedInvoice,
      routerResult,
      rawTextLength: trimmedText.length,
    };
  }

  /**
   * Reads a PDF invoice (path or bytes), extracts text, and parses structured JSON.
   */
  async extractFromPdf(
    pdfInput: string | Uint8Array | Buffer,
  ): Promise<{ extraction: InvoiceExtractionResult; totalPages: number }> {
    const pdfResult = await extractTextFromPdf(pdfInput);
    const extraction = await this.extractFromText(pdfResult.text);
    return {
      extraction,
      totalPages: pdfResult.totalPages,
    };
  }

  /**
   * Performs full PDF/text extraction + deterministic 3-way reconciliation against PO (and optional GRN).
   */
  async reconcile(input: ReconcileInvoiceInput): Promise<FullReconciliationResult> {
    let totalPages: number | null = null;
    let extraction: InvoiceExtractionResult;

    if (input.invoiceText !== undefined) {
      extraction = await this.extractFromText(input.invoiceText);
    } else if (input.invoicePdf !== undefined) {
      const pdfExtraction = await this.extractFromPdf(input.invoicePdf);
      extraction = pdfExtraction.extraction;
      totalPages = pdfExtraction.totalPages;
    } else {
      throw new InvoiceExtractionError(
        'Either `invoicePdf` or `invoiceText` must be provided for reconciliation.',
      );
    }

    const reconciliation = validateThreeWayMatch(extraction.invoice, input.po, {
      ...input.matchOptions,
      grn: input.grn,
    });

    return {
      extraction,
      reconciliation,
      totalPages,
    };
  }

  /**
   * Processes a batch of PDF/text invoices concurrently through the hybrid AI router
   * (local llama.cpp RPC first, automatic failover to Groq/DeepInfra) and reconciles each
   * extracted invoice against its corresponding PO and optional GRN.
   */
  async reconcileBatch(
    items: BatchReconciliationItem[],
    options: Omit<BatchOptions, 'onJobComplete'> = {},
  ): Promise<BatchReconciliationOutput> {
    const startTime = Date.now();
    const concurrency = Math.max(1, options.concurrency ?? 4);
    const stopOnError = options.stopOnError ?? false;
    const results: BatchReconciliationResultItem[] = new Array(items.length);

    let nextIndex = 0;
    let shouldStop = false;

    const worker = async (): Promise<void> => {
      while (!shouldStop) {
        const currentIndex = nextIndex++;
        if (currentIndex >= items.length) {
          return;
        }
        const item = items[currentIndex];
        if (!item) {
          return;
        }

        try {
          const result = await this.reconcile(item);
          results[currentIndex] = { id: item.id, ok: true, result };
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          results[currentIndex] = { id: item.id, ok: false, error };
          if (stopOnError) {
            shouldStop = true;
          }
        }
      }
    };

    const workerCount = Math.min(concurrency, Math.max(1, items.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const populated = results.filter(
      (entry): entry is BatchReconciliationResultItem => entry !== undefined,
    );

    let succeeded = 0;
    let failed = 0;
    let matchedCount = 0;
    let discrepancyCount = 0;
    let localCount = 0;
    let cloudFailoverCount = 0;

    for (const entry of populated) {
      if (entry.ok) {
        succeeded += 1;
        if (entry.result.reconciliation.matched) {
          matchedCount += 1;
        } else {
          discrepancyCount += 1;
        }
        if (entry.result.extraction.routerResult.providerUsed === 'local') {
          localCount += 1;
        } else {
          cloudFailoverCount += 1;
        }
      } else {
        failed += 1;
      }
    }

    return {
      results: populated,
      summary: {
        total: items.length,
        succeeded,
        failed,
        matchedCount,
        discrepancyCount,
        localCount,
        cloudFailoverCount,
        totalLatencyMs: Date.now() - startTime,
      },
    };
  }
}

function findMatchingPoLine(
  invLine: ExtractedLineItem,
  poLines: PurchaseOrderLineItem[],
  matchedPoIndices: Set<number>,
): number | null {
  const invSku = normalizeCode(invLine.sku);
  if (invSku.length > 0) {
    const idx = poLines.findIndex(
      (poLine, i) => !matchedPoIndices.has(i) && normalizeCode(poLine.sku) === invSku,
    );
    if (idx !== -1) return idx;
  }

  const invDesc = normalizeDescription(invLine.description);
  if (invDesc.length > 0) {
    const idx = poLines.findIndex(
      (poLine, i) =>
        !matchedPoIndices.has(i) && normalizeDescription(poLine.description) === invDesc,
    );
    if (idx !== -1) return idx;
  }

  if (invLine.lineNumber !== null) {
    const idx = poLines.findIndex(
      (poLine, i) =>
        !matchedPoIndices.has(i) &&
        (poLine.lineNumber !== undefined
          ? poLine.lineNumber === invLine.lineNumber
          : i + 1 === invLine.lineNumber),
    );
    if (idx !== -1) return idx;
  }

  const invHsn = normalizeCode(invLine.hsnCode);
  const hsnCandidates = poLines
    .map((poLine, i) => ({ poLine, i }))
    .filter(
      ({ poLine, i }) => !matchedPoIndices.has(i) && normalizeCode(poLine.hsnCode) === invHsn,
    );
  if (hsnCandidates.length === 1 && hsnCandidates[0]) {
    return hsnCandidates[0].i;
  }

  return null;
}

function findMatchingGrnLine(
  invLine: ExtractedLineItem,
  poLine: PurchaseOrderLineItem | null,
  grnLines: GoodsReceiptLineItem[],
  matchedGrnIndices: Set<number>,
): number | null {
  const targetSku = normalizeCode(invLine.sku ?? poLine?.sku);
  if (targetSku.length > 0) {
    const idx = grnLines.findIndex(
      (g, i) => !matchedGrnIndices.has(i) && normalizeCode(g.sku) === targetSku,
    );
    if (idx !== -1) return idx;
  }

  const targetDesc = normalizeDescription(poLine?.description ?? invLine.description);
  if (targetDesc.length > 0) {
    const idx = grnLines.findIndex(
      (g, i) =>
        !matchedGrnIndices.has(i) &&
        g.description !== undefined &&
        normalizeDescription(g.description) === targetDesc,
    );
    if (idx !== -1) return idx;
  }

  const targetLineNum = invLine.lineNumber ?? poLine?.lineNumber;
  if (targetLineNum !== undefined && targetLineNum !== null) {
    const idx = grnLines.findIndex(
      (g, i) =>
        !matchedGrnIndices.has(i) &&
        (g.lineNumber !== undefined ? g.lineNumber === targetLineNum : i + 1 === targetLineNum),
    );
    if (idx !== -1) return idx;
  }

  const targetHsn = normalizeCode(poLine?.hsnCode ?? invLine.hsnCode);
  const hsnCandidates = grnLines
    .map((g, i) => ({ g, i }))
    .filter(({ g, i }) => !matchedGrnIndices.has(i) && normalizeCode(g.hsnCode) === targetHsn);
  if (hsnCandidates.length === 1 && hsnCandidates[0]) {
    return hsnCandidates[0].i;
  }

  return null;
}

/**
 * Deterministic 3-way reconciliation validator comparing extracted vendor invoice data
 * against Purchase Order benchmarks, statutory GSTIN / state-code tax rules, and optional
 * Goods Receipt Note quantities.
 */
export function validateThreeWayMatch(
  rawInvoice: ExtractedInvoice,
  rawPo: PurchaseOrder,
  options: ThreeWayMatchOptions = {},
): ReconciliationReport {
  const invoice = ExtractedInvoiceSchema.parse(rawInvoice);
  const po = PurchaseOrderSchema.parse(rawPo);
  const grn = options.grn ? GoodsReceiptNoteSchema.parse(options.grn) : null;

  const unitPriceTolerance = options.unitPriceTolerance ?? 0;
  const taxTolerance = options.taxTolerance ?? 0.05;
  const subtotalTolerance = options.subtotalTolerance ?? 0.05;
  const strictGstinChecksum = options.strictGstinChecksum ?? false;
  const allowPartialBilling = options.allowPartialBilling ?? true;

  const discrepancies: Discrepancy[] = [];

  // 1. PO reference & currency check
  if (
    invoice.poNumber &&
    normalizeCode(invoice.poNumber) !== normalizeCode(po.poNumber)
  ) {
    discrepancies.push({
      code: 'PO_NUMBER_MISMATCH',
      severity: 'ERROR',
      field: 'poNumber',
      message: `Invoice references PO "${invoice.poNumber}" instead of "${po.poNumber}".`,
      expected: po.poNumber,
      actual: invoice.poNumber,
    });
  }

  if (grn && normalizeCode(grn.poNumber) !== normalizeCode(po.poNumber)) {
    discrepancies.push({
      code: 'PO_NUMBER_MISMATCH',
      severity: 'ERROR',
      field: 'grn.poNumber',
      message: `GRN "${grn.grnNumber}" references PO "${grn.poNumber}" instead of "${po.poNumber}".`,
      expected: po.poNumber,
      actual: grn.poNumber,
    });
  }

  if (normalizeCode(invoice.currency) !== normalizeCode(po.currency)) {
    discrepancies.push({
      code: 'CURRENCY_MISMATCH',
      severity: 'ERROR',
      field: 'currency',
      message: `Invoice currency "${invoice.currency}" does not match PO currency "${po.currency}".`,
      expected: po.currency,
      actual: invoice.currency,
    });
  }

  // 2. GSTIN structure, state-code, checksum, and counterparty equality
  const vendorGstinCheck = validateGstin(invoice.vendorGstin);
  const buyerGstinCheck = validateGstin(invoice.buyerGstin);
  const poVendorGstin = normalizeGstin(po.vendorGstin);
  const poBuyerGstin = normalizeGstin(po.buyerGstin);

  if (!vendorGstinCheck.validStateCode) {
    discrepancies.push({
      code: 'INVALID_GSTIN_STATE_CODE',
      severity: 'ERROR',
      field: 'vendorGstin',
      message: `Vendor GSTIN "${vendorGstinCheck.normalized}" contains invalid Indian GST state code "${vendorGstinCheck.stateCode ?? 'unknown'}".`,
      expected: 'Valid 2-digit Indian GST state code (01-38, 97, 99)',
      actual: vendorGstinCheck.stateCode,
    });
  } else if (!vendorGstinCheck.validFormat) {
    discrepancies.push({
      code: 'INVALID_VENDOR_GSTIN',
      severity: 'ERROR',
      field: 'vendorGstin',
      message: vendorGstinCheck.errors.join(' '),
      actual: vendorGstinCheck.normalized,
    });
  } else if (!vendorGstinCheck.validChecksum) {
    discrepancies.push({
      code: 'GSTIN_CHECKSUM_MISMATCH',
      severity: strictGstinChecksum ? 'ERROR' : 'WARNING',
      field: 'vendorGstin',
      message: `Vendor GSTIN "${vendorGstinCheck.normalized}" failed mod-36 check digit verification (expected "${vendorGstinCheck.expectedChecksum}").`,
      expected: vendorGstinCheck.expectedChecksum,
      actual: vendorGstinCheck.normalized.charAt(14),
    });
  }

  if (!buyerGstinCheck.validStateCode) {
    discrepancies.push({
      code: 'INVALID_GSTIN_STATE_CODE',
      severity: 'ERROR',
      field: 'buyerGstin',
      message: `Buyer GSTIN "${buyerGstinCheck.normalized}" contains invalid Indian GST state code "${buyerGstinCheck.stateCode ?? 'unknown'}".`,
      expected: 'Valid 2-digit Indian GST state code (01-38, 97, 99)',
      actual: buyerGstinCheck.stateCode,
    });
  } else if (!buyerGstinCheck.validFormat) {
    discrepancies.push({
      code: 'INVALID_BUYER_GSTIN',
      severity: 'ERROR',
      field: 'buyerGstin',
      message: buyerGstinCheck.errors.join(' '),
      actual: buyerGstinCheck.normalized,
    });
  } else if (!buyerGstinCheck.validChecksum) {
    discrepancies.push({
      code: 'GSTIN_CHECKSUM_MISMATCH',
      severity: strictGstinChecksum ? 'ERROR' : 'WARNING',
      field: 'buyerGstin',
      message: `Buyer GSTIN "${buyerGstinCheck.normalized}" failed mod-36 check digit verification (expected "${buyerGstinCheck.expectedChecksum}").`,
      expected: buyerGstinCheck.expectedChecksum,
      actual: buyerGstinCheck.normalized.charAt(14),
    });
  }

  if (vendorGstinCheck.normalized !== poVendorGstin) {
    discrepancies.push({
      code: 'VENDOR_GSTIN_MISMATCH',
      severity: 'ERROR',
      field: 'vendorGstin',
      message: `Invoice vendor GSTIN "${vendorGstinCheck.normalized}" does not match PO vendor GSTIN "${poVendorGstin}".`,
      expected: poVendorGstin,
      actual: vendorGstinCheck.normalized,
    });
  }

  if (buyerGstinCheck.normalized !== poBuyerGstin) {
    discrepancies.push({
      code: 'BUYER_GSTIN_MISMATCH',
      severity: 'ERROR',
      field: 'buyerGstin',
      message: `Invoice buyer GSTIN "${buyerGstinCheck.normalized}" does not match PO buyer GSTIN "${poBuyerGstin}".`,
      expected: poBuyerGstin,
      actual: buyerGstinCheck.normalized,
    });
  }

  const rawPos = invoice.placeOfSupplyStateCode ?? po.placeOfSupplyStateCode ?? null;
  if (rawPos) {
    const posCode = extractStateCode(rawPos);
    if (!posCode || !GST_STATE_CODES[posCode]) {
      discrepancies.push({
        code: 'INVALID_GSTIN_STATE_CODE',
        severity: 'ERROR',
        field: 'placeOfSupplyStateCode',
        message: `Place of supply state code "${rawPos}" is not a valid Indian GST state code.`,
        expected: 'Valid 2-digit GST state code',
        actual: rawPos,
      });
    }
  }

  const supplyAnalysis = determineSupplyType(
    vendorGstinCheck.normalized,
    buyerGstinCheck.normalized,
    rawPos,
  );

  if (supplyAnalysis && invoice.totalTax > taxTolerance) {
    if (supplyAnalysis.supplyType === 'INTRA_STATE') {
      if (invoice.igst > taxTolerance) {
        discrepancies.push({
          code: 'TAX_REGIME_MISMATCH',
          severity: 'ERROR',
          field: 'igst',
          message: `Intra-state supply (state ${supplyAnalysis.vendorStateCode} -> ${supplyAnalysis.recipientStateCode}) must charge CGST+SGST, not IGST (${invoice.igst}).`,
          expected: 0,
          actual: invoice.igst,
        });
      }
      if (Math.abs(invoice.cgst - invoice.sgst) > taxTolerance) {
        discrepancies.push({
          code: 'CGST_SGST_SPLIT_MISMATCH',
          severity: 'ERROR',
          field: 'cgst/sgst',
          message: `Intra-state CGST (${invoice.cgst}) and SGST (${invoice.sgst}) must be split equally.`,
          expected: invoice.cgst,
          actual: invoice.sgst,
        });
      }
    } else {
      if (invoice.cgst > taxTolerance || invoice.sgst > taxTolerance) {
        discrepancies.push({
          code: 'TAX_REGIME_MISMATCH',
          severity: 'ERROR',
          field: 'cgst/sgst',
          message: `Inter-state supply (state ${supplyAnalysis.vendorStateCode} -> ${supplyAnalysis.recipientStateCode}) must charge IGST, not CGST (${invoice.cgst}) / SGST (${invoice.sgst}).`,
          expected: 0,
          actual: roundCurrency(invoice.cgst + invoice.sgst),
        });
      }
    }
  }

  // 3. Line-item 3-way matching (Invoice <-> PO <-> optional GRN)
  const matchedPoIndices = new Set<number>();
  const matchedGrnIndices = new Set<number>();
  const lineMatches: LineMatchSummary[] = [];

  let computedInvoiceLineSum = 0;
  let computedExpectedSubtotal = 0;
  let computedExpectedTax = 0;

  for (let i = 0; i < invoice.lineItems.length; i++) {
    const invLine = invoice.lineItems[i];
    if (!invLine) continue;

    computedInvoiceLineSum += invLine.lineTotal;

    const poIdx = findMatchingPoLine(invLine, po.lineItems, matchedPoIndices);
    const poLine = poIdx !== null ? (po.lineItems[poIdx] ?? null) : null;
    if (poIdx !== null) {
      matchedPoIndices.add(poIdx);
    }

    let grnIdx: number | null = null;
    let grnLine: GoodsReceiptLineItem | null = null;
    if (grn) {
      grnIdx = findMatchingGrnLine(invLine, poLine, grn.lineItems, matchedGrnIndices);
      if (grnIdx !== null) {
        matchedGrnIndices.add(grnIdx);
        grnLine = grn.lineItems[grnIdx] ?? null;
      }
    }

    let lineHasError = false;

    const invArithmeticExpected = roundCurrency(
      invLine.quantity * invLine.unitPrice - (invLine.discount ?? 0),
    );
    if (Math.abs(invLine.lineTotal - invArithmeticExpected) > subtotalTolerance) {
      lineHasError = true;
      discrepancies.push({
        code: 'LINE_TOTAL_ARITHMETIC_MISMATCH',
        severity: 'ERROR',
        field: `lineItems[${i}].lineTotal`,
        lineIndex: i,
        message: `Line ${i + 1} ("${invLine.description}") lineTotal ${invLine.lineTotal} != qty(${invLine.quantity}) * unitPrice(${invLine.unitPrice})${invLine.discount ? ` - discount(${invLine.discount})` : ''} = ${invArithmeticExpected}.`,
        expected: invArithmeticExpected,
        actual: invLine.lineTotal,
      });
    }

    if (!poLine) {
      lineHasError = true;
      discrepancies.push({
        code: 'UNEXPECTED_LINE_ITEM',
        severity: 'ERROR',
        field: `lineItems[${i}]`,
        lineIndex: i,
        message: `Invoice line ${i + 1} ("${invLine.description}", HSN ${invLine.hsnCode}) does not match any item in PO "${po.poNumber}".`,
        actual: invLine.description,
      });

      lineMatches.push({
        invoiceLineIndex: i,
        poLineIndex: null,
        grnLineIndex: null,
        description: invLine.description,
        sku: invLine.sku,
        invoiceHsn: invLine.hsnCode,
        poHsn: null,
        invoiceQty: invLine.quantity,
        poQty: null,
        grnAcceptedQty: null,
        invoiceUnitPrice: invLine.unitPrice,
        poUnitPrice: null,
        priceDelta: null,
        invoiceLineTotal: invLine.lineTotal,
        expectedLineTotal: null,
        status: 'UNMATCHED',
      });
      continue;
    }

    // HSN Code validation
    const invHsn = normalizeCode(invLine.hsnCode);
    const poHsn = normalizeCode(poLine.hsnCode);
    if (invHsn !== poHsn) {
      lineHasError = true;
      discrepancies.push({
        code: 'HSN_MISMATCH',
        severity: 'ERROR',
        field: `lineItems[${i}].hsnCode`,
        lineIndex: i,
        message: `Line ${i + 1} ("${invLine.description}") HSN "${invHsn}" does not match PO HSN "${poHsn}".`,
        expected: poHsn,
        actual: invHsn,
      });
    }

    // Unit Price validation
    const priceDelta = roundCurrency(invLine.unitPrice - poLine.unitPrice);
    if (Math.abs(invLine.unitPrice - poLine.unitPrice) > unitPriceTolerance + 1e-6) {
      lineHasError = true;
      discrepancies.push({
        code: 'PRICE_MISMATCH',
        severity: 'ERROR',
        field: `lineItems[${i}].unitPrice`,
        lineIndex: i,
        message: `Line ${i + 1} ("${invLine.description}") unit price ${invLine.unitPrice} mismatches PO unit price ${poLine.unitPrice} (delta: ${priceDelta > 0 ? '+' : ''}${priceDelta}).`,
        expected: poLine.unitPrice,
        actual: invLine.unitPrice,
      });
    }

    // PO Quantity validation
    if (invLine.quantity > poLine.quantity + 1e-6) {
      lineHasError = true;
      discrepancies.push({
        code: 'QUANTITY_EXCEEDS_PO',
        severity: 'ERROR',
        field: `lineItems[${i}].quantity`,
        lineIndex: i,
        message: `Line ${i + 1} ("${invLine.description}") billed quantity ${invLine.quantity} exceeds PO ordered quantity ${poLine.quantity}.`,
        expected: poLine.quantity,
        actual: invLine.quantity,
      });
    } else if (invLine.quantity < poLine.quantity - 1e-6) {
      if (!allowPartialBilling) {
        lineHasError = true;
      }
      discrepancies.push({
        code: 'PARTIAL_QUANTITY_BILLED',
        severity: allowPartialBilling ? 'WARNING' : 'ERROR',
        field: `lineItems[${i}].quantity`,
        lineIndex: i,
        message: `Line ${i + 1} ("${invLine.description}") billed quantity ${invLine.quantity} is less than PO quantity ${poLine.quantity}.`,
        expected: poLine.quantity,
        actual: invLine.quantity,
      });
    }

    // GRN 3-way Quantity validation (when GRN provided)
    let grnAcceptedQty: number | null = null;
    if (grn) {
      grnAcceptedQty = grnLine
        ? (grnLine.acceptedQuantity ?? grnLine.receivedQuantity)
        : 0;
      if (!grnLine || invLine.quantity > grnAcceptedQty + 1e-6) {
        lineHasError = true;
        discrepancies.push({
          code: 'QUANTITY_EXCEEDS_GRN',
          severity: 'ERROR',
          field: `lineItems[${i}].quantity`,
          lineIndex: i,
          message: `Line ${i + 1} ("${invLine.description}") billed quantity ${invLine.quantity} exceeds GRN accepted quantity ${grnAcceptedQty}.`,
          expected: grnAcceptedQty,
          actual: invLine.quantity,
        });
      }
    }

    // Line GST rate check
    if (
      invLine.gstRate !== null &&
      Math.abs(invLine.gstRate - poLine.gstRate) > 1e-6
    ) {
      lineHasError = true;
      discrepancies.push({
        code: 'TAX_RATE_MISMATCH',
        severity: 'ERROR',
        field: `lineItems[${i}].gstRate`,
        lineIndex: i,
        message: `Line ${i + 1} ("${invLine.description}") GST rate ${invLine.gstRate}% does not match PO rate ${poLine.gstRate}%.`,
        expected: poLine.gstRate,
        actual: invLine.gstRate,
      });
    }

    const expectedLineTotal = roundCurrency(
      invLine.quantity * poLine.unitPrice - (invLine.discount ?? 0),
    );
    const expectedLineTax = roundCurrency(expectedLineTotal * (poLine.gstRate / 100));

    computedExpectedSubtotal += expectedLineTotal;
    computedExpectedTax += expectedLineTax;

    lineMatches.push({
      invoiceLineIndex: i,
      poLineIndex: poIdx,
      grnLineIndex: grnIdx,
      description: invLine.description,
      sku: invLine.sku,
      invoiceHsn: invHsn,
      poHsn,
      invoiceQty: invLine.quantity,
      poQty: poLine.quantity,
      grnAcceptedQty,
      invoiceUnitPrice: invLine.unitPrice,
      poUnitPrice: poLine.unitPrice,
      priceDelta,
      invoiceLineTotal: invLine.lineTotal,
      expectedLineTotal,
      status: lineHasError ? 'DISCREPANCY' : 'MATCHED',
    });
  }

  // Flag any PO lines missing from invoice
  for (let j = 0; j < po.lineItems.length; j++) {
    if (!matchedPoIndices.has(j)) {
      const poLine = po.lineItems[j];
      if (!poLine) continue;
      discrepancies.push({
        code: 'MISSING_PO_LINE_ITEM',
        severity: allowPartialBilling ? 'WARNING' : 'ERROR',
        field: `po.lineItems[${j}]`,
        message: `PO line ${j + 1} ("${poLine.description}") was not billed on invoice "${invoice.invoiceNumber}".`,
        expected: poLine.quantity,
        actual: 0,
      });
    }
  }

  // 4. Subtotal, tax totals, and grand total checks
  const roundedLineSum = roundCurrency(computedInvoiceLineSum);
  const expectedSubtotal = roundCurrency(computedExpectedSubtotal);
  const expectedTotalTax = roundCurrency(computedExpectedTax);
  const taxComponentsSum = roundCurrency(
    invoice.cgst + invoice.sgst + invoice.igst + invoice.cess,
  );
  const expectedGrandTotal = roundCurrency(
    expectedSubtotal + expectedTotalTax + invoice.roundOff,
  );

  if (Math.abs(invoice.subtotal - roundedLineSum) > subtotalTolerance) {
    discrepancies.push({
      code: 'SUBTOTAL_MISMATCH',
      severity: 'ERROR',
      field: 'subtotal',
      message: `Invoice subtotal (${invoice.subtotal}) does not equal sum of invoice line totals (${roundedLineSum}).`,
      expected: roundedLineSum,
      actual: invoice.subtotal,
    });
  }

  if (Math.abs(invoice.totalTax - taxComponentsSum) > taxTolerance) {
    discrepancies.push({
      code: 'TAX_SUM_MISMATCH',
      severity: 'ERROR',
      field: 'totalTax',
      message: `Invoice totalTax (${invoice.totalTax}) does not equal CGST+SGST+IGST+Cess (${taxComponentsSum}).`,
      expected: taxComponentsSum,
      actual: invoice.totalTax,
    });
  }

  if (
    matchedPoIndices.size === invoice.lineItems.length &&
    Math.abs(invoice.totalTax - expectedTotalTax) > taxTolerance
  ) {
    discrepancies.push({
      code: 'TAX_TOTAL_MISMATCH',
      severity: 'ERROR',
      field: 'totalTax',
      message: `Invoice totalTax (${invoice.totalTax}) deviates from expected PO-derived GST total (${expectedTotalTax}).`,
      expected: expectedTotalTax,
      actual: invoice.totalTax,
    });
  }

  const invoiceArithmeticGrandTotal = roundCurrency(
    invoice.subtotal + invoice.totalTax + invoice.roundOff,
  );
  if (Math.abs(invoice.grandTotal - invoiceArithmeticGrandTotal) > subtotalTolerance) {
    discrepancies.push({
      code: 'GRAND_TOTAL_MISMATCH',
      severity: 'ERROR',
      field: 'grandTotal',
      message: `Invoice grandTotal (${invoice.grandTotal}) does not equal subtotal + totalTax + roundOff (${invoiceArithmeticGrandTotal}).`,
      expected: invoiceArithmeticGrandTotal,
      actual: invoice.grandTotal,
    });
  } else if (
    matchedPoIndices.size === invoice.lineItems.length &&
    Math.abs(invoice.grandTotal - expectedGrandTotal) > subtotalTolerance
  ) {
    discrepancies.push({
      code: 'GRAND_TOTAL_MISMATCH',
      severity: 'ERROR',
      field: 'grandTotal',
      message: `Invoice grandTotal (${invoice.grandTotal}) deviates from PO-expected grand total (${expectedGrandTotal}).`,
      expected: expectedGrandTotal,
      actual: invoice.grandTotal,
    });
  }

  const errorCount = discrepancies.filter((d) => d.severity === 'ERROR').length;
  const warningCount = discrepancies.filter((d) => d.severity === 'WARNING').length;

  return {
    status: errorCount === 0 ? 'MATCHED' : 'DISCREPANCY',
    matched: errorCount === 0,
    threeWayMode: grn ? 'INVOICE_PO_GRN' : 'INVOICE_PO_TAX',
    invoiceNumber: invoice.invoiceNumber,
    poNumber: po.poNumber,
    grnNumber: grn ? grn.grnNumber : null,
    supplyType: supplyAnalysis ? supplyAnalysis.supplyType : 'UNKNOWN',
    vendorStateCode: vendorGstinCheck.stateCode,
    recipientStateCode: supplyAnalysis
      ? supplyAnalysis.recipientStateCode
      : buyerGstinCheck.stateCode,
    lineMatches,
    totals: {
      invoiceSubtotal: invoice.subtotal,
      expectedSubtotal,
      invoiceCgst: invoice.cgst,
      invoiceSgst: invoice.sgst,
      invoiceIgst: invoice.igst,
      invoiceCess: invoice.cess,
      invoiceTotalTax: invoice.totalTax,
      expectedTotalTax,
      invoiceGrandTotal: invoice.grandTotal,
      expectedGrandTotal,
      grandTotalVariance: roundCurrency(invoice.grandTotal - expectedGrandTotal),
    },
    discrepancies,
    errorCount,
    warningCount,
  };
}
