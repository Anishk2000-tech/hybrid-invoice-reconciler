/**
 * Indian GSTIN (Goods and Services Tax Identification Number) validation,
 * state-code lookup, check-digit calculation, and intra/inter-state tax regime checks.
 */

export const GST_STATE_CODES: Readonly<Record<string, string>> = {
  '01': 'Jammu & Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '25': 'Daman & Diu',
  '26': 'Dadra & Nagar Haveli and Daman & Diu',
  '27': 'Maharashtra',
  '28': 'Andhra Pradesh (Pre-2014)',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman & Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '97': 'Other Territory',
  '99': 'Centre Jurisdiction',
};

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const GSTIN_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export type SupplyType = 'INTRA_STATE' | 'INTER_STATE';

export interface GstinValidationResult {
  input: string;
  normalized: string;
  validFormat: boolean;
  validStateCode: boolean;
  validChecksum: boolean;
  isValid: boolean;
  stateCode: string | null;
  stateName: string | null;
  pan: string | null;
  entityCode: string | null;
  expectedChecksum: string | null;
  errors: string[];
}

export interface SupplyTypeAnalysis {
  supplyType: SupplyType;
  vendorStateCode: string;
  vendorStateName: string | null;
  recipientStateCode: string;
  recipientStateName: string | null;
}

/**
 * Normalizes a GSTIN string by trimming whitespace and uppercasing.
 */
export function normalizeGstin(gstin: string): string {
  return gstin.trim().toUpperCase();
}

/**
 * Computes the 15th check character for a 14-character GSTIN prefix
 * using the official GSTN base-36 weighted mod-36 algorithm.
 */
export function computeGstinCheckDigit(prefix14: string): string {
  const normalized = normalizeGstin(prefix14);
  if (normalized.length < 14) {
    throw new Error(`Expected at least 14 characters for GSTIN prefix, got ${normalized.length}`);
  }

  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const ch = normalized.charAt(i);
    const codePoint = GSTIN_ALPHABET.indexOf(ch);
    if (codePoint === -1) {
      throw new Error(`Invalid character "${ch}" at index ${i} in GSTIN prefix`);
    }
    const factor = i % 2 === 0 ? 1 : 2;
    const product = codePoint * factor;
    const hash = Math.floor(product / 36) + (product % 36);
    sum += hash;
  }

  const checkIndex = (36 - (sum % 36)) % 36;
  return GSTIN_ALPHABET.charAt(checkIndex);
}

/**
 * Validates a 15-character Indian GSTIN for structure, state code, and check digit.
 */
export function validateGstin(gstin: string): GstinValidationResult {
  const normalized = normalizeGstin(gstin);
  const errors: string[] = [];

  const validFormat = GSTIN_REGEX.test(normalized);
  if (!validFormat) {
    errors.push(
      `GSTIN "${normalized}" does not match 15-character pattern (2-digit state + 10-char PAN + entity + Z + checksum).`,
    );
  }

  const stateCode = /^[0-9]{2}/.test(normalized) ? normalized.slice(0, 2) : null;
  const stateName = stateCode ? (GST_STATE_CODES[stateCode] ?? null) : null;
  const validStateCode = stateCode !== null && stateName !== null;

  if (stateCode !== null && !validStateCode) {
    errors.push(`GSTIN "${normalized}" has invalid state code "${stateCode}".`);
  } else if (stateCode === null) {
    errors.push(`GSTIN "${normalized}" is missing a numeric 2-digit state code prefix.`);
  }

  let expectedChecksum: string | null = null;
  let validChecksum = false;

  if (normalized.length === 15 && /^[0-9A-Z]{15}$/.test(normalized)) {
    try {
      expectedChecksum = computeGstinCheckDigit(normalized.slice(0, 14));
      validChecksum = expectedChecksum === normalized.charAt(14);
      if (!validChecksum) {
        errors.push(
          `GSTIN "${normalized}" check digit mismatch: expected "${expectedChecksum}", got "${normalized.charAt(14)}".`,
        );
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  return {
    input: gstin,
    normalized,
    validFormat,
    validStateCode,
    validChecksum,
    isValid: validFormat && validStateCode && validChecksum,
    stateCode,
    stateName,
    pan: validFormat ? normalized.slice(2, 12) : null,
    entityCode: validFormat ? normalized.charAt(12) : null,
    expectedChecksum,
    errors,
  };
}

/**
 * Extracts a 2-digit state code from either a full GSTIN, a raw 2-digit code,
 * or strings like "27-Maharashtra".
 */
export function extractStateCode(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().toUpperCase();
  const match = /^([0-9]{2})/.exec(trimmed);
  if (match && match[1]) {
    return match[1];
  }
  const byName = Object.entries(GST_STATE_CODES).find(
    ([, name]) => name.toUpperCase() === trimmed,
  );
  return byName ? byName[0] : null;
}

/**
 * Determines whether a transaction is intra-state (CGST + SGST) or inter-state (IGST)
 * based on supplier GSTIN state code and recipient/place-of-supply state code.
 */
export function determineSupplyType(
  vendorGstin: string,
  buyerGstin: string,
  placeOfSupplyStateCode?: string | null,
): SupplyTypeAnalysis | null {
  const vendorStateCode = extractStateCode(vendorGstin);
  const recipientStateCode =
    extractStateCode(placeOfSupplyStateCode) ?? extractStateCode(buyerGstin);

  if (!vendorStateCode || !recipientStateCode) {
    return null;
  }

  return {
    supplyType: vendorStateCode === recipientStateCode ? 'INTRA_STATE' : 'INTER_STATE',
    vendorStateCode,
    vendorStateName: GST_STATE_CODES[vendorStateCode] ?? null,
    recipientStateCode,
    recipientStateName: GST_STATE_CODES[recipientStateCode] ?? null,
  };
}
