import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function escapePdfText(line: string): string {
  return line
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * Generates a minimal, spec-compliant single-page PDF 1.4 buffer containing plain text lines.
 */
export function buildTextPdfBuffer(lines: string[]): Buffer {
  const streamCommands = [
    'BT',
    '/F1 10 Tf',
    '48 756 Td',
    '14 TL',
    ...lines.map((line, index) =>
      index === 0
        ? `(${escapePdfText(line)}) Tj`
        : `T* (${escapePdfText(line)}) Tj`,
    ),
    'ET',
  ].join('\n');

  const streamLength = Buffer.byteLength(streamCommands, 'latin1');

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${streamLength} >>\nstream\n${streamCommands}\nendstream\nendobj\n`,
  ];

  const header = '%PDF-1.4\n';
  const parts: string[] = [header];
  const offsets: number[] = [];
  let cursor = Buffer.byteLength(header, 'latin1');

  for (const obj of objects) {
    offsets.push(cursor);
    parts.push(obj);
    cursor += Buffer.byteLength(obj, 'latin1');
  }

  const xrefOffset = cursor;
  const xrefLines = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n `),
  ];

  const trailer = [
    ...xrefLines,
    'trailer',
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    'startxref',
    String(xrefOffset),
    '%%EOF\n',
  ].join('\n');

  parts.push(trailer);
  return Buffer.from(parts.join(''), 'latin1');
}

const SAMPLE_INVOICE_LINES = [
  'TAX INVOICE',
  'Invoice Number: INV-AIP-2026-0411',
  'Invoice Date: 2026-11-25',
  'Purchase Order Ref: PO-2026-0842',
  'Currency: INR',
  '',
  'Supplier: Apex Industrial Precision Pvt Ltd',
  'Supplier GSTIN: 29AABCU9603R1ZJ',
  'Buyer: Meridian Robotics India Pvt Ltd',
  'Buyer GSTIN: 27AAACP3680L1Z4',
  'Place of Supply: 27 - Maharashtra',
  '',
  'Line Items:',
  '1 | SKU: SRV-MTR-400W | 400W AC Brushless Servo Motor | HSN: 85015110 | Qty: 10 NOS | Rate: 12500.00 | GST: 18% | Amount: 125000.00',
  '2 | SKU: ENC-OPT-2048 | Optical Incremental Rotary Encoder 2048 PPR | HSN: 90318000 | Qty: 20 NOS | Rate: 3200.00 | GST: 18% | Amount: 64000.00',
  '',
  'Taxable Subtotal: 189000.00',
  'CGST: 0.00 | SGST: 0.00 | IGST (18%): 34020.00 | Cess: 0.00',
  'Total Tax: 34020.00',
  'Round Off: 0.00',
  'Grand Total: 223020.00',
];

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const outPath = path.resolve(path.dirname(currentFile), 'sample-invoice.pdf');
  const pdfBuffer = buildTextPdfBuffer(SAMPLE_INVOICE_LINES);
  await writeFile(outPath, pdfBuffer);
  console.log(`Generated sample PDF invoice at ${outPath} (${pdfBuffer.byteLength} bytes)`);
}
