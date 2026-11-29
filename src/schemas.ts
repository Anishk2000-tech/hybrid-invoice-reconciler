import { z } from 'zod';

/**
 * Strict line-item schema for LLM extraction (all fields explicitly required,
 * using nullable() instead of optional() to comply with OpenAI/llama.cpp strict JSON Schema).
 */
export const ExtractedLineItemSchema = z.strictObject({
  lineNumber: z.number().int().positive().nullable(),
  sku: z.string().nullable(),
  description: z.string().min(1),
  hsnCode: z.string().min(1),
  quantity: z.number().positive(),
  unit: z.string().nullable(),
  unitPrice: z.number().nonnegative(),
  discount: z.number().nonnegative().nullable(),
  gstRate: z.number().min(0).max(100).nullable(),
  lineTotal: z.number().nonnegative(),
});

/**
 * Strict schema for vendor PDF invoices extracted via LLM with temperature 0.0.
 */
export const ExtractedInvoiceSchema = z.strictObject({
  invoiceNumber: z.string().min(1),
  invoiceDate: z.string().min(1),
  poNumber: z.string().nullable(),
  vendorName: z.string().min(1),
  vendorGstin: z.string().min(1),
  buyerName: z.string().nullable(),
  buyerGstin: z.string().min(1),
  placeOfSupplyStateCode: z.string().nullable(),
  currency: z.string().min(1),
  lineItems: z.array(ExtractedLineItemSchema).min(1),
  subtotal: z.number().nonnegative(),
  cgst: z.number().nonnegative(),
  sgst: z.number().nonnegative(),
  igst: z.number().nonnegative(),
  cess: z.number().nonnegative(),
  totalTax: z.number().nonnegative(),
  roundOff: z.number(),
  grandTotal: z.number().nonnegative(),
});

export type ExtractedLineItem = z.infer<typeof ExtractedLineItemSchema>;
export type ExtractedInvoice = z.infer<typeof ExtractedInvoiceSchema>;

/**
 * Purchase Order (PO) line-item schema.
 */
export const PurchaseOrderLineItemSchema = z.object({
  lineNumber: z.number().int().positive().optional(),
  sku: z.string().optional(),
  description: z.string().min(1),
  hsnCode: z.string().min(1),
  quantity: z.number().positive(),
  unit: z.string().optional(),
  unitPrice: z.number().nonnegative(),
  gstRate: z.number().min(0).max(100),
});

/**
 * Authoritative Purchase Order schema used as the primary benchmark during reconciliation.
 */
export const PurchaseOrderSchema = z.object({
  poNumber: z.string().min(1),
  poDate: z.string().optional(),
  vendorName: z.string().optional(),
  vendorGstin: z.string().min(1),
  buyerName: z.string().optional(),
  buyerGstin: z.string().min(1),
  placeOfSupplyStateCode: z.string().optional(),
  currency: z.string().default('INR'),
  lineItems: z.array(PurchaseOrderLineItemSchema).min(1),
  expectedSubtotal: z.number().nonnegative().optional(),
  expectedTax: z.number().nonnegative().optional(),
  expectedTotal: z.number().nonnegative().optional(),
});

export type PurchaseOrderLineItem = z.infer<typeof PurchaseOrderLineItemSchema>;
export type PurchaseOrder = z.infer<typeof PurchaseOrderSchema>;

/**
 * Optional Goods Receipt Note (GRN) line-item schema for full 3-way PO <-> GRN <-> Invoice matching.
 */
export const GoodsReceiptLineItemSchema = z.object({
  lineNumber: z.number().int().positive().optional(),
  sku: z.string().optional(),
  description: z.string().optional(),
  hsnCode: z.string().optional(),
  receivedQuantity: z.number().nonnegative(),
  acceptedQuantity: z.number().nonnegative().optional(),
  rejectedQuantity: z.number().nonnegative().optional(),
});

export const GoodsReceiptNoteSchema = z.object({
  grnNumber: z.string().min(1),
  poNumber: z.string().min(1),
  receivedDate: z.string().optional(),
  lineItems: z.array(GoodsReceiptLineItemSchema).min(1),
});

export type GoodsReceiptLineItem = z.infer<typeof GoodsReceiptLineItemSchema>;
export type GoodsReceiptNote = z.infer<typeof GoodsReceiptNoteSchema>;

/**
 * Strict JSON Schema representation generated from Zod v4 for OpenAI-compatible
 * `response_format: { type: "json_schema", ... }`.
 */
const rawInvoiceJsonSchema = z.toJSONSchema(ExtractedInvoiceSchema, {
  target: 'draft-7',
}) as Record<string, unknown>;
delete rawInvoiceJsonSchema.$schema;

export const INVOICE_JSON_SCHEMA = rawInvoiceJsonSchema;

export type DiscrepancySeverity = 'ERROR' | 'WARNING';

export type DiscrepancyCode =
  | 'PO_NUMBER_MISMATCH'
  | 'CURRENCY_MISMATCH'
  | 'INVALID_VENDOR_GSTIN'
  | 'INVALID_BUYER_GSTIN'
  | 'INVALID_GSTIN_STATE_CODE'
  | 'GSTIN_CHECKSUM_MISMATCH'
  | 'VENDOR_GSTIN_MISMATCH'
  | 'BUYER_GSTIN_MISMATCH'
  | 'TAX_REGIME_MISMATCH'
  | 'CGST_SGST_SPLIT_MISMATCH'
  | 'UNEXPECTED_LINE_ITEM'
  | 'MISSING_PO_LINE_ITEM'
  | 'HSN_MISMATCH'
  | 'PRICE_MISMATCH'
  | 'QUANTITY_EXCEEDS_PO'
  | 'QUANTITY_EXCEEDS_GRN'
  | 'PARTIAL_QUANTITY_BILLED'
  | 'LINE_TOTAL_ARITHMETIC_MISMATCH'
  | 'TAX_RATE_MISMATCH'
  | 'SUBTOTAL_MISMATCH'
  | 'TAX_SUM_MISMATCH'
  | 'TAX_TOTAL_MISMATCH'
  | 'GRAND_TOTAL_MISMATCH';

export interface Discrepancy {
  code: DiscrepancyCode;
  severity: DiscrepancySeverity;
  field: string;
  message: string;
  expected?: string | number | null;
  actual?: string | number | null;
  lineIndex?: number;
}

export interface LineMatchSummary {
  invoiceLineIndex: number;
  poLineIndex: number | null;
  grnLineIndex: number | null;
  description: string;
  sku: string | null;
  invoiceHsn: string;
  poHsn: string | null;
  invoiceQty: number;
  poQty: number | null;
  grnAcceptedQty: number | null;
  invoiceUnitPrice: number;
  poUnitPrice: number | null;
  priceDelta: number | null;
  invoiceLineTotal: number;
  expectedLineTotal: number | null;
  status: 'MATCHED' | 'DISCREPANCY' | 'UNMATCHED';
}

export interface ReconciliationTotals {
  invoiceSubtotal: number;
  expectedSubtotal: number;
  invoiceCgst: number;
  invoiceSgst: number;
  invoiceIgst: number;
  invoiceCess: number;
  invoiceTotalTax: number;
  expectedTotalTax: number;
  invoiceGrandTotal: number;
  expectedGrandTotal: number;
  grandTotalVariance: number;
}

export interface ReconciliationReport {
  status: 'MATCHED' | 'DISCREPANCY';
  matched: boolean;
  threeWayMode: 'INVOICE_PO_GRN' | 'INVOICE_PO_TAX';
  invoiceNumber: string;
  poNumber: string;
  grnNumber: string | null;
  supplyType: 'INTRA_STATE' | 'INTER_STATE' | 'UNKNOWN';
  vendorStateCode: string | null;
  recipientStateCode: string | null;
  lineMatches: LineMatchSummary[];
  totals: ReconciliationTotals;
  discrepancies: Discrepancy[];
  errorCount: number;
  warningCount: number;
}
