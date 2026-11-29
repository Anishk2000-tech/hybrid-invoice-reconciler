import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildTextPdfBuffer } from '../examples/generate-sample.js';
import {
  HybridAIRouter,
  HybridRouterError,
  InvoiceExtractionError,
  InvoiceExtractor,
  buildChatCompletionsUrl,
  computeGstinCheckDigit,
  extractTextFromPdf,
  validateGstin,
  validateThreeWayMatch,
  type ExtractedInvoice,
  type GoodsReceiptNote,
  type PurchaseOrder,
} from '../src/index.js';

const VENDOR_GSTIN_KA = '29AABCU9603R1ZJ'; // State 29 (Karnataka), valid checksum
const BUYER_GSTIN_MH = '27AAACP3680L1Z4'; // State 27 (Maharashtra), valid checksum
const BUYER_GSTIN_KA = '29AAACB2894G1ZJ'; // State 29 (Karnataka), valid checksum

function createSamplePo(overrides: Partial<PurchaseOrder> = {}): PurchaseOrder {
  return {
    poNumber: 'PO-2026-0842',
    poDate: '2026-11-15',
    vendorName: 'Apex Industrial Precision Pvt Ltd',
    vendorGstin: VENDOR_GSTIN_KA,
    buyerName: 'Meridian Robotics India Pvt Ltd',
    buyerGstin: BUYER_GSTIN_MH,
    placeOfSupplyStateCode: '27',
    currency: 'INR',
    lineItems: [
      {
        lineNumber: 1,
        sku: 'SRV-MTR-400W',
        description: '400W AC Brushless Servo Motor',
        hsnCode: '85015110',
        quantity: 10,
        unit: 'NOS',
        unitPrice: 12500,
        gstRate: 18,
      },
      {
        lineNumber: 2,
        sku: 'ENC-OPT-2048',
        description: 'Optical Incremental Rotary Encoder 2048 PPR',
        hsnCode: '90318000',
        quantity: 20,
        unit: 'NOS',
        unitPrice: 3200,
        gstRate: 18,
      },
    ],
    expectedSubtotal: 189000,
    expectedTax: 34020,
    expectedTotal: 223020,
    ...overrides,
  };
}

function createSampleGrn(overrides: Partial<GoodsReceiptNote> = {}): GoodsReceiptNote {
  return {
    grnNumber: 'GRN-2026-1194',
    poNumber: 'PO-2026-0842',
    receivedDate: '2026-11-24',
    lineItems: [
      {
        lineNumber: 1,
        sku: 'SRV-MTR-400W',
        description: '400W AC Brushless Servo Motor',
        hsnCode: '85015110',
        receivedQuantity: 10,
        acceptedQuantity: 10,
        rejectedQuantity: 0,
      },
      {
        lineNumber: 2,
        sku: 'ENC-OPT-2048',
        description: 'Optical Incremental Rotary Encoder 2048 PPR',
        hsnCode: '90318000',
        receivedQuantity: 20,
        acceptedQuantity: 20,
        rejectedQuantity: 0,
      },
    ],
    ...overrides,
  };
}

function createValidInvoice(overrides: Partial<ExtractedInvoice> = {}): ExtractedInvoice {
  return {
    invoiceNumber: 'INV-AIP-2026-0411',
    invoiceDate: '2026-11-25',
    poNumber: 'PO-2026-0842',
    vendorName: 'Apex Industrial Precision Pvt Ltd',
    vendorGstin: VENDOR_GSTIN_KA,
    buyerName: 'Meridian Robotics India Pvt Ltd',
    buyerGstin: BUYER_GSTIN_MH,
    placeOfSupplyStateCode: '27',
    currency: 'INR',
    lineItems: [
      {
        lineNumber: 1,
        sku: 'SRV-MTR-400W',
        description: '400W AC Brushless Servo Motor',
        hsnCode: '85015110',
        quantity: 10,
        unit: 'NOS',
        unitPrice: 12500,
        discount: null,
        gstRate: 18,
        lineTotal: 125000,
      },
      {
        lineNumber: 2,
        sku: 'ENC-OPT-2048',
        description: 'Optical Incremental Rotary Encoder 2048 PPR',
        hsnCode: '90318000',
        quantity: 20,
        unit: 'NOS',
        unitPrice: 3200,
        discount: null,
        gstRate: 18,
        lineTotal: 64000,
      },
    ],
    subtotal: 189000,
    cgst: 0,
    sgst: 0,
    igst: 34020,
    cess: 0,
    totalTax: 34020,
    roundOff: 0,
    grandTotal: 223020,
    ...overrides,
  };
}

function makeOpenAiJsonResponse(contentObj: unknown, model = 'test-model'): Response {
  const content =
    typeof contentObj === 'string' ? contentObj : JSON.stringify(contentObj);
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: 420,
        completion_tokens: 180,
        total_tokens: 600,
      },
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    },
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GSTIN and state-code validation', () => {
  it('validates authentic 15-char GSTINs including state lookup and mod-36 check digit', () => {
    const ka = validateGstin(VENDOR_GSTIN_KA);
    expect(ka.isValid).toBe(true);
    expect(ka.validFormat).toBe(true);
    expect(ka.validStateCode).toBe(true);
    expect(ka.validChecksum).toBe(true);
    expect(ka.stateCode).toBe('29');
    expect(ka.stateName).toBe('Karnataka');
    expect(ka.pan).toBe('AABCU9603R');

    const mh = validateGstin(BUYER_GSTIN_MH);
    expect(mh.isValid).toBe(true);
    expect(mh.stateCode).toBe('27');
    expect(mh.stateName).toBe('Maharashtra');

    // Special Indian GST jurisdictions (38 Ladakh, 97 Other Territory, 99 Centre)
    const ladakhPrefix = '38AABCU9603R1Z';
    const ladakh = validateGstin(ladakhPrefix + computeGstinCheckDigit(ladakhPrefix));
    expect(ladakh.isValid).toBe(true);
    expect(ladakh.stateName).toBe('Ladakh');
  });

  it('rejects invalid Indian GST state codes (e.g. 00, 45, 98)', () => {
    const prefix45 = '45AABCU9603R1Z';
    const invalidStateGstin = prefix45 + computeGstinCheckDigit(prefix45);
    const result = validateGstin(invalidStateGstin);

    expect(result.validStateCode).toBe(false);
    expect(result.isValid).toBe(false);
    expect(result.errors.some((e) => e.includes('invalid state code "45"'))).toBe(true);

    const zeroState = validateGstin('00AABCU9603R1Z5');
    expect(zeroState.validStateCode).toBe(false);
    expect(zeroState.isValid).toBe(false);
  });

  it('flags invalid vendor GSTIN state code during 3-way reconciliation', () => {
    const badPrefix = '45AABCU9603R1Z';
    const badGstin = badPrefix + computeGstinCheckDigit(badPrefix);
    const po = createSamplePo({ vendorGstin: badGstin });
    const invoice = createValidInvoice({ vendorGstin: badGstin });

    const report = validateThreeWayMatch(invoice, po);
    expect(report.matched).toBe(false);
    expect(report.discrepancies.some((d) => d.code === 'INVALID_GSTIN_STATE_CODE')).toBe(true);
  });

  it('enforces inter-state IGST vs intra-state CGST+SGST rules from GSTIN state codes', () => {
    // Inter-state (29 Karnataka -> 27 Maharashtra) mistakenly billed as CGST+SGST
    const poInter = createSamplePo();
    const wrongRegimeInter = createValidInvoice({
      cgst: 17010,
      sgst: 17010,
      igst: 0,
      totalTax: 34020,
    });
    const interReport = validateThreeWayMatch(wrongRegimeInter, poInter);
    expect(interReport.matched).toBe(false);
    expect(interReport.supplyType).toBe('INTER_STATE');
    expect(interReport.discrepancies.some((d) => d.code === 'TAX_REGIME_MISMATCH')).toBe(true);

    // Intra-state (29 Karnataka -> 29 Karnataka) mistakenly billed as IGST
    const poIntra = createSamplePo({
      buyerGstin: BUYER_GSTIN_KA,
      placeOfSupplyStateCode: '29',
    });
    const wrongRegimeIntra = createValidInvoice({
      buyerGstin: BUYER_GSTIN_KA,
      placeOfSupplyStateCode: '29',
      cgst: 0,
      sgst: 0,
      igst: 34020,
      totalTax: 34020,
    });
    const intraReport = validateThreeWayMatch(wrongRegimeIntra, poIntra);
    expect(intraReport.matched).toBe(false);
    expect(intraReport.supplyType).toBe('INTRA_STATE');
    expect(intraReport.discrepancies.some((d) => d.code === 'TAX_REGIME_MISMATCH')).toBe(true);

    // Intra-state with valid equal CGST + SGST split passes
    const validIntra = createValidInvoice({
      buyerGstin: BUYER_GSTIN_KA,
      placeOfSupplyStateCode: '29',
      cgst: 17010,
      sgst: 17010,
      igst: 0,
      totalTax: 34020,
    });
    const validIntraReport = validateThreeWayMatch(validIntra, poIntra);
    expect(validIntraReport.matched).toBe(true);
    expect(validIntraReport.supplyType).toBe('INTRA_STATE');
  });

  it('treats GSTIN check-digit mismatch as warning by default and error in strict mode', () => {
    const tamperedGstin = '29AABCU9603R1ZX'; // valid state 29, valid format, wrong checksum X vs J
    const po = createSamplePo({ vendorGstin: tamperedGstin });
    const invoice = createValidInvoice({ vendorGstin: tamperedGstin });

    const lenient = validateThreeWayMatch(invoice, po, { strictGstinChecksum: false });
    expect(lenient.matched).toBe(true);
    expect(lenient.warningCount).toBe(1);
    expect(lenient.discrepancies[0]?.code).toBe('GSTIN_CHECKSUM_MISMATCH');

    const strict = validateThreeWayMatch(invoice, po, { strictGstinChecksum: true });
    expect(strict.matched).toBe(false);
    expect(strict.errorCount).toBe(1);
    expect(strict.discrepancies[0]?.code).toBe('GSTIN_CHECKSUM_MISMATCH');
  });
});

describe('3-way matching validator (price, HSN, GRN, tax totals)', () => {
  it('passes full 3-way PO <-> GRN <-> Invoice match when all values align', () => {
    const report = validateThreeWayMatch(createValidInvoice(), createSamplePo(), {
      grn: createSampleGrn(),
    });

    expect(report.status).toBe('MATCHED');
    expect(report.matched).toBe(true);
    expect(report.threeWayMode).toBe('INVOICE_PO_GRN');
    expect(report.errorCount).toBe(0);
    expect(report.totals.grandTotalVariance).toBe(0);
    expect(report.lineMatches).toHaveLength(2);
    expect(report.lineMatches.every((l) => l.status === 'MATCHED')).toBe(true);
  });

  it('detects line-item unit price mismatches and resulting tax/grand total variance', () => {
    const po = createSamplePo();
    // Vendor inflates Servo Motor unit price from 12,500 -> 13,000 (+500/unit => +5,000 subtotal)
    const invoice = createValidInvoice({
      lineItems: [
        {
          lineNumber: 1,
          sku: 'SRV-MTR-400W',
          description: '400W AC Brushless Servo Motor',
          hsnCode: '85015110',
          quantity: 10,
          unit: 'NOS',
          unitPrice: 13000,
          discount: null,
          gstRate: 18,
          lineTotal: 130000,
        },
        {
          lineNumber: 2,
          sku: 'ENC-OPT-2048',
          description: 'Optical Incremental Rotary Encoder 2048 PPR',
          hsnCode: '90318000',
          quantity: 20,
          unit: 'NOS',
          unitPrice: 3200,
          discount: null,
          gstRate: 18,
          lineTotal: 64000,
        },
      ],
      subtotal: 194000,
      igst: 34920,
      totalTax: 34920,
      grandTotal: 228920,
    });

    const report = validateThreeWayMatch(invoice, po);
    expect(report.matched).toBe(false);
    expect(report.status).toBe('DISCREPANCY');

    const priceError = report.discrepancies.find((d) => d.code === 'PRICE_MISMATCH');
    expect(priceError).toBeDefined();
    expect(priceError?.expected).toBe(12500);
    expect(priceError?.actual).toBe(13000);
    expect(priceError?.lineIndex).toBe(0);

    expect(report.lineMatches[0]?.priceDelta).toBe(500);
    expect(report.lineMatches[0]?.status).toBe('DISCREPANCY');
    expect(report.totals.grandTotalVariance).toBe(5900);
    expect(report.discrepancies.some((d) => d.code === 'TAX_TOTAL_MISMATCH')).toBe(true);
    expect(report.discrepancies.some((d) => d.code === 'GRAND_TOTAL_MISMATCH')).toBe(true);
  });

  it('catches sub-rupee unit price drift unless within explicit tolerance', () => {
    const po = createSamplePo();
    const invoice = createValidInvoice();
    invoice.lineItems[0]!.unitPrice = 12500.05;
    invoice.lineItems[0]!.lineTotal = 125000.5;
    invoice.subtotal = 189000.5;
    invoice.igst = 34020.09;
    invoice.totalTax = 34020.09;
    invoice.grandTotal = 223020.59;

    const strictReport = validateThreeWayMatch(invoice, po);
    expect(strictReport.discrepancies.some((d) => d.code === 'PRICE_MISMATCH')).toBe(true);

    const tolerantReport = validateThreeWayMatch(invoice, po, {
      unitPriceTolerance: 0.1,
      subtotalTolerance: 1.0,
      taxTolerance: 0.5,
    });
    expect(tolerantReport.matched).toBe(true);
  });

  it('detects HSN code mismatch and GRN accepted-quantity overbilling', () => {
    const po = createSamplePo();
    const grn = createSampleGrn({
      lineItems: [
        {
          lineNumber: 1,
          sku: 'SRV-MTR-400W',
          receivedQuantity: 10,
          acceptedQuantity: 8, // 2 units rejected at QC
          rejectedQuantity: 2,
        },
        {
          lineNumber: 2,
          sku: 'ENC-OPT-2048',
          receivedQuantity: 20,
          acceptedQuantity: 20,
          rejectedQuantity: 0,
        },
      ],
    });

    const invoice = createValidInvoice();
    invoice.lineItems[1]!.hsnCode = '90319000'; // Wrong HSN

    const report = validateThreeWayMatch(invoice, po, { grn });
    expect(report.matched).toBe(false);
    expect(report.discrepancies.some((d) => d.code === 'HSN_MISMATCH')).toBe(true);
    expect(report.discrepancies.some((d) => d.code === 'QUANTITY_EXCEEDS_GRN')).toBe(true);
  });

  it('detects vendor GSTIN mismatch, unexpected line items, and tax math tampering', () => {
    const po = createSamplePo();
    const invoice = createValidInvoice({
      vendorGstin: BUYER_GSTIN_KA, // Wrong vendor GSTIN (still valid state 29)
      totalTax: 35000, // Does not match igst=34020
      grandTotal: 224000,
    });
    invoice.lineItems.push({
      lineNumber: 3,
      sku: 'CBL-SHLD-5M',
      description: 'Unordered Shielded Cable 5m',
      hsnCode: '85444290',
      quantity: 5,
      unit: 'NOS',
      unitPrice: 400,
      discount: null,
      gstRate: 18,
      lineTotal: 2000,
    });

    const report = validateThreeWayMatch(invoice, po);
    expect(report.matched).toBe(false);
    expect(report.discrepancies.some((d) => d.code === 'VENDOR_GSTIN_MISMATCH')).toBe(true);
    expect(report.discrepancies.some((d) => d.code === 'UNEXPECTED_LINE_ITEM')).toBe(true);
    expect(report.discrepancies.some((d) => d.code === 'SUBTOTAL_MISMATCH')).toBe(true);
    expect(report.discrepancies.some((d) => d.code === 'TAX_SUM_MISMATCH')).toBe(true);
  });
});

describe('HybridAIRouter local llama.cpp RPC & 15s cloud failover', () => {
  it('normalizes OpenAI-compatible URLs accurately for llama.cpp, Groq, and DeepInfra', () => {
    expect(buildChatCompletionsUrl('http://127.0.0.1:8080')).toBe(
      'http://127.0.0.1:8080/v1/chat/completions',
    );
    expect(buildChatCompletionsUrl('http://127.0.0.1:8080/v1/')).toBe(
      'http://127.0.0.1:8080/v1/chat/completions',
    );
    expect(buildChatCompletionsUrl('https://api.groq.com/openai/v1')).toBe(
      'https://api.groq.com/openai/v1/chat/completions',
    );
    expect(buildChatCompletionsUrl('https://api.deepinfra.com/v1/openai')).toBe(
      'https://api.deepinfra.com/v1/openai/chat/completions',
    );
  });

  it('uses local llama.cpp RPC server first when responsive and enforces temperature 0.0', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      expect(url).toBe('http://127.0.0.1:8080/v1/chat/completions');
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.temperature).toBe(0.0);
      return makeOpenAiJsonResponse(createValidInvoice(), 'qwen2.5-14b');
    });

    const router = new HybridAIRouter({
      localBaseUrl: 'http://127.0.0.1:8080',
      groq: { apiKey: 'gsk_test' },
      deepinfra: { apiKey: 'di_test' },
      fetchFn: fetchMock,
    });

    const result = await router.complete({
      temperature: 0.0,
      messages: [{ role: 'user', content: 'extract' }],
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.providerUsed).toBe('local');
    expect(result.failedOver).toBe(false);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]?.status).toBe('success');
  });

  it('automatically fails over to Groq after 15-second local llama.cpp timeout', async () => {
    vi.useFakeTimers();

    const failoverEvents: Array<{ from: string; to: string; reason: string }> = [];

    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:8080')) {
        // Simulate hung local llama.cpp RPC node that only exits when AbortSignal fires
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new Error('Aborted')),
            { once: true },
          );
        });
      }

      if (url.startsWith('https://api.groq.com/openai/v1')) {
        const headers = init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe('Bearer gsk_failover_key');
        return Promise.resolve(
          makeOpenAiJsonResponse(createValidInvoice(), 'llama-3.3-70b-versatile'),
        );
      }

      throw new Error(`Unexpected endpoint called: ${url}`);
    });

    const router = new HybridAIRouter({
      localTimeoutMs: 15_000,
      groq: { apiKey: 'gsk_failover_key' },
      deepinfra: { apiKey: 'di_backup_key' },
      fetchFn: fetchMock,
      onFailover: ({ from, to, reason }) => {
        failoverEvents.push({ from, to, reason });
      },
    });

    const pendingCompletion = router.complete({
      temperature: 0.0,
      messages: [{ role: 'user', content: 'extract invoice' }],
    });

    // At 14.9s local is still pending (no cloud call yet)
    await vi.advanceTimersByTimeAsync(14_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // At 15.0s local aborts and immediately fails over to Groq
    await vi.advanceTimersByTimeAsync(1);
    const result = await pendingCompletion;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.providerUsed).toBe('groq');
    expect(result.failedOver).toBe(true);
    expect(result.failoverReason).toContain('15000ms');
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]?.provider).toBe('local');
    expect(result.attempts[0]?.status).toBe('timeout');
    expect(result.attempts[1]?.provider).toBe('groq');
    expect(result.attempts[1]?.status).toBe('success');
    expect(failoverEvents).toEqual([
      {
        from: 'local',
        to: 'groq',
        reason: 'Local/provider timeout exceeded (15000ms)',
      },
    ]);
  });

  it('fails over from local ECONNREFUSED -> Groq 503 -> DeepInfra 200', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('127.0.0.1:8080')) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8080');
      }
      if (url.includes('api.groq.com')) {
        return new Response('Service Unavailable', { status: 503 });
      }
      if (url.includes('api.deepinfra.com')) {
        return makeOpenAiJsonResponse(
          createValidInvoice(),
          'meta-llama/Llama-3.3-70B-Instruct',
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const router = new HybridAIRouter({
      groq: { apiKey: 'gsk_key' },
      deepinfra: { apiKey: 'di_key' },
      fetchFn: fetchMock,
    });

    const result = await router.complete({
      temperature: 0.0,
      messages: [{ role: 'user', content: 'extract' }],
    });

    expect(result.providerUsed).toBe('deepinfra');
    expect(result.failedOver).toBe(true);
    expect(result.attempts.map((a) => `${a.provider}:${a.status}`)).toEqual([
      'local:error',
      'groq:error',
      'deepinfra:success',
    ]);
  });

  it('throws HybridRouterError with diagnostic attempt chain when all providers fail', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error('network down');
    });

    const router = new HybridAIRouter({
      groq: { apiKey: 'gsk_key' },
      deepinfra: { apiKey: undefined },
      fetchFn: fetchMock,
    });

    await expect(
      router.complete({
        messages: [{ role: 'user', content: 'hello' }],
      }),
    ).rejects.toMatchObject({
      name: 'HybridRouterError',
      attempts: [
        expect.objectContaining({ provider: 'local', status: 'error' }),
        expect.objectContaining({ provider: 'groq', status: 'error' }),
        expect.objectContaining({ provider: 'deepinfra', status: 'skipped' }),
      ],
    });
  });
});

describe('InvoiceExtractor PDF extraction, strict JSON schema, and batch routing', () => {
  it('extracts text from a PDF buffer and reconciles end-to-end with temperature 0.0 and json_schema', async () => {
    const pdfBuffer = buildTextPdfBuffer([
      'TAX INVOICE INV-AIP-2026-0411 Date: 2026-11-25',
      'PO: PO-2026-0842 | Currency: INR',
      `Vendor GSTIN: ${VENDOR_GSTIN_KA}`,
      `Buyer GSTIN: ${BUYER_GSTIN_MH} | Place of Supply: 27`,
      '1. SRV-MTR-400W 400W AC Brushless Servo Motor HSN 85015110 Qty 10 Rate 12500 Total 125000',
      '2. ENC-OPT-2048 Optical Incremental Rotary Encoder 2048 PPR HSN 90318000 Qty 20 Rate 3200 Total 64000',
      'Subtotal 189000 | IGST 34020 | Grand Total 223020',
    ]);

    const pdfText = await extractTextFromPdf(pdfBuffer);
    expect(pdfText.totalPages).toBe(1);
    expect(pdfText.text).toContain('INV-AIP-2026-0411');

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(payload.temperature).toBe(0.0);
      expect(payload.response_format).toMatchObject({
        type: 'json_schema',
        json_schema: {
          name: 'extracted_invoice',
          strict: true,
        },
      });
      // Also verify markdown code-fence stripping works cleanly
      return makeOpenAiJsonResponse(
        `\`\`\`json\n${JSON.stringify(createValidInvoice())}\n\`\`\``,
      );
    });

    const extractor = new InvoiceExtractor({ fetchFn: fetchMock });
    const result = await extractor.reconcile({
      invoicePdf: pdfBuffer,
      po: createSamplePo(),
      grn: createSampleGrn(),
    });

    expect(result.totalPages).toBe(1);
    expect(result.extraction.routerResult.providerUsed).toBe('local');
    expect(result.reconciliation.matched).toBe(true);
    expect(result.reconciliation.threeWayMode).toBe('INVOICE_PO_GRN');
  });

  it('retries with json_object when provider rejects json_schema with HTTP 400', async () => {
    const seenFormats: Array<string | undefined> = [];

    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const payload = JSON.parse(String(init?.body)) as {
        response_format?: { type?: string };
      };
      seenFormats.push(payload.response_format?.type);

      if (payload.response_format?.type === 'json_schema') {
        return new Response('json_schema unsupported for model', { status: 400 });
      }
      return makeOpenAiJsonResponse(createValidInvoice());
    });

    const extractor = new InvoiceExtractor({ fetchFn: fetchMock });
    const extraction = await extractor.extractFromText('Sample invoice text');

    expect(seenFormats).toEqual(['json_schema', 'json_object']);
    expect(extraction.invoice.invoiceNumber).toBe('INV-AIP-2026-0411');
  });

  it('rejects extracted JSON that fails strict Zod schema validation', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      makeOpenAiJsonResponse({
        invoiceNumber: 'INV-BAD',
        // Missing required fields & extra unknown field
        unexpectedExtraField: true,
      }),
    );

    const extractor = new InvoiceExtractor({ fetchFn: fetchMock });
    await expect(
      extractor.extractFromText('Sample invoice text'),
    ).rejects.toBeInstanceOf(InvoiceExtractionError);
  });

  it('runs batch reconciliation jobs locally first with per-job 15s cloud failover', async () => {
    vi.useFakeTimers();

    const poMatched = createSamplePo();
    const poMismatch = createSamplePo({ poNumber: 'PO-2026-0843' });

    const validInv1 = createValidInvoice({ invoiceNumber: 'INV-1' });
    const validInv2 = createValidInvoice({
      invoiceNumber: 'INV-2',
      poNumber: 'PO-2026-0843',
    });
    const priceMismatchInv3 = createValidInvoice({
      invoiceNumber: 'INV-3',
      lineItems: [
        {
          ...createValidInvoice().lineItems[0]!,
          unitPrice: 12999,
          lineTotal: 129990,
        },
        createValidInvoice().lineItems[1]!,
      ],
      subtotal: 193990,
      igst: 34918.2,
      totalTax: 34918.2,
      grandTotal: 228908.2,
    });

    let localCallCount = 0;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ content: string }>;
      };
      const promptText = body.messages[1]?.content ?? '';

      if (url.includes('127.0.0.1:8080')) {
        localCallCount += 1;
        if (promptText.includes('JOB_HANG_LOCAL')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason ?? new Error('Aborted')),
              { once: true },
            );
          });
        }
        if (promptText.includes('JOB_PRICE_MISMATCH')) {
          return Promise.resolve(makeOpenAiJsonResponse(priceMismatchInv3));
        }
        return Promise.resolve(makeOpenAiJsonResponse(validInv1));
      }

      if (url.includes('api.groq.com')) {
        return Promise.resolve(makeOpenAiJsonResponse(validInv2));
      }

      throw new Error(`Unexpected endpoint: ${url}`);
    });

    const extractor = new InvoiceExtractor({
      localTimeoutMs: 15_000,
      groq: { apiKey: 'gsk_batch_key' },
      fetchFn: fetchMock,
    });

    const batchPromise = extractor.reconcileBatch(
      [
        { id: 'inv-1', invoiceText: 'JOB_OK_LOCAL Invoice 1', po: poMatched },
        { id: 'inv-2', invoiceText: 'JOB_HANG_LOCAL Invoice 2', po: poMismatch },
        { id: 'inv-3', invoiceText: 'JOB_PRICE_MISMATCH Invoice 3', po: poMatched },
      ],
      { concurrency: 3 },
    );

    await vi.advanceTimersByTimeAsync(15_000);
    const batchResult = await batchPromise;

    expect(localCallCount).toBe(3);
    expect(batchResult.summary.total).toBe(3);
    expect(batchResult.summary.succeeded).toBe(3);
    expect(batchResult.summary.failed).toBe(0);
    expect(batchResult.summary.localCount).toBe(2);
    expect(batchResult.summary.cloudFailoverCount).toBe(1);
    expect(batchResult.summary.matchedCount).toBe(2);
    expect(batchResult.summary.discrepancyCount).toBe(1);

    const job2 = batchResult.results[1];
    expect(job2?.ok).toBe(true);
    if (job2?.ok) {
      expect(job2.result.extraction.routerResult.providerUsed).toBe('groq');
      expect(job2.result.extraction.routerResult.failedOver).toBe(true);
    }

    const job3 = batchResult.results[2];
    expect(job3?.ok).toBe(true);
    if (job3?.ok) {
      expect(job3.result.reconciliation.matched).toBe(false);
      expect(
        job3.result.reconciliation.discrepancies.some((d) => d.code === 'PRICE_MISMATCH'),
      ).toBe(true);
    }
  });
});
