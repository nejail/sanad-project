/**
 * Car insurance (after Version 2 user testing, 2 December 2026).
 *
 * Testers asked for a way to use their car insurance instead of paying. A driver adds their insurer,
 * policy number and expiry date in Profile > Car Insurance. Nothing changes until SANAD has verified
 * the policy: while it is pending (or was not verified) bookings are priced as usual. Once verified,
 * the demo plan below applies automatically on Review Order.
 *
 * This is a demo: there is no connection to real insurers yet. In the development build an admin
 * verifies a policy with `npm run verify:insurance` (the security rules stop drivers from marking
 * their own policy verified); on a phone without Firebase, the Car Insurance screen has demo buttons.
 */
import type { Order, Quote, QuoteLine, ServiceId } from './types';

export type InsuranceStatus = 'pending' | 'verified' | 'rejected';

/** What the driver entered, and where SANAD's check stands. Dates are ISO strings. */
export interface Insurance {
  company: string;
  policyNumber: string;
  expiry: string; // yyyy-mm-dd
  status: InsuranceStatus;
  submittedAt: string;
  reviewedAt?: string; // when it was verified or not verified
  reviewNote?: string; // why it was not verified
}

/** What the driver types on the Car Insurance screen. */
export interface InsuranceInput {
  company: string;
  policyNumber: string;
  expiry: string;
}

/** Demo plan: roadside help is covered in full, everything else gets this discount. */
export const INSURANCE_DISCOUNT_RATE = 0.15;

/** Roadside help covered in full by the demo plan, as serviceId:optionId ('*' = every option). */
const COVERED: string[] = ['emergency:*', 'battery:jump', 'tire:flat', 'tire:change'];

export type InsuranceBenefit = 'covered' | 'discount';

/** The demo plan's benefit for a service: 'covered' (nothing to pay) or 'discount' (15% off). */
export function insuranceBenefit(serviceId: ServiceId, optionId: string): InsuranceBenefit {
  return COVERED.includes(`${serviceId}:*`) || COVERED.includes(`${serviceId}:${optionId}`) ? 'covered' : 'discount';
}

/** The demo plan in plain words, for the Car Insurance screen. */
export const INSURANCE_PLAN: { icon: string; title: string; text: string }[] = [
  { icon: 'shield-checkmark-outline', title: 'Covered in full', text: 'Towing, lockout and other emergency help, battery jump start, flat tire fix and tire change: nothing to pay.' },
  { icon: 'pricetag-outline', title: `${Math.round(INSURANCE_DISCOUNT_RATE * 100)}% off`, text: 'Every other service: car wash, oil change, fuel delivery, battery replacement and tire rotation.' },
];

const POLICY_RE = /^[A-Za-z0-9][A-Za-z0-9/-]{3,29}$/;

/** Today as yyyy-mm-dd (local time). */
export function today(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** True for a real calendar date written yyyy-mm-dd. */
function isDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Checks the form. Returns a message per field that needs fixing (empty when it can be sent). */
export function validateInsurance(input: InsuranceInput, now = new Date()): Partial<Record<keyof InsuranceInput, string>> {
  const errors: Partial<Record<keyof InsuranceInput, string>> = {};
  const company = input.company.trim();
  if (company.length < 2) errors.company = 'Enter the name of your insurance company.';
  else if (company.length > 60) errors.company = 'Keep the company name under 60 characters.';
  if (!POLICY_RE.test(input.policyNumber.trim())) errors.policyNumber = 'Enter the policy number as it appears on your card (4 to 30 letters, numbers, - or /).';
  const expiry = input.expiry.trim();
  if (!isDate(expiry)) errors.expiry = 'Enter the expiry date as YYYY-MM-DD, for example 2027-06-30.';
  else if (expiry < today(now)) errors.expiry = 'This policy has expired. Enter a policy that is still valid.';
  return errors;
}

/** A new or changed policy, waiting for SANAD to verify it. Benefits do not apply yet. */
export function submitInsurance(input: InsuranceInput, now = new Date()): Insurance {
  return {
    company: input.company.trim(),
    policyNumber: input.policyNumber.trim().toUpperCase(),
    expiry: input.expiry.trim(),
    status: 'pending',
    submittedAt: now.toISOString(),
  };
}

/** The result of SANAD's check (an admin in the development build, the demo buttons otherwise). */
export function reviewInsurance(ins: Insurance, verified: boolean, now = new Date(), note?: string): Insurance {
  const reviewed: Insurance = { ...ins, status: verified ? 'verified' : 'rejected', reviewedAt: now.toISOString() };
  if (!verified) reviewed.reviewNote = note ?? 'We could not confirm this policy with the insurer. Check the details and send them again.';
  else delete reviewed.reviewNote;
  return reviewed;
}

/** True when the benefits apply: verified and not expired. Pending or not verified policies never count. */
export function insuranceActive(ins: Insurance | undefined, now = new Date()): boolean {
  return !!ins && ins.status === 'verified' && ins.expiry >= today(now);
}

/** Short status for the Profile menu and the Car Insurance screen. */
export function insuranceStatusText(ins: Insurance | undefined, now = new Date()): string {
  if (!ins) return 'Add your policy to get covered services and discounts';
  if (ins.status === 'pending') return `${ins.company}: waiting for verification`;
  if (ins.status === 'rejected') return `${ins.company}: not verified, check your details`;
  if (!insuranceActive(ins, now)) return `${ins.company}: expired on ${ins.expiry}`;
  return `${ins.company}: verified, benefits active`;
}

/** The insurance details saved on an order, so the technician knows who pays. */
export interface OrderInsurance {
  company: string;
  policyNumber: string;
  benefit: InsuranceBenefit;
}

/**
 * Applies a verified policy to a quote. Covered services cost nothing; others get the discount
 * before VAT. Returns the quote unchanged when the policy does not apply.
 */
export function applyInsurance(quote: Quote, serviceId: ServiceId, optionId: string, ins: Insurance | undefined, now = new Date()): Quote {
  if (!ins || !insuranceActive(ins, now) || quote.subtotal <= 0) return quote;
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const vatRate = quote.subtotal ? quote.vat / quote.subtotal : 0;
  const benefit = insuranceBenefit(serviceId, optionId);
  const off = benefit === 'covered' ? quote.subtotal : round2(quote.subtotal * INSURANCE_DISCOUNT_RATE);
  const line: QuoteLine = {
    label: benefit === 'covered' ? `Covered by ${ins.company}` : `${ins.company} insurance discount (${Math.round(INSURANCE_DISCOUNT_RATE * 100)}%)`,
    amount: -off,
  };
  const subtotal = round2(Math.max(0, quote.subtotal - off));
  const vat = round2(subtotal * vatRate);
  return { ...quote, lines: [...quote.lines, line], subtotal, vat, total: round2(subtotal + vat) };
}

/** How an order is paid, in a few words: "Cash", "Card", "Covered by X" or "Cash (X discount)". */
export function paymentText(order: Pick<Order, 'payment' | 'insurance'>): string {
  if (order.payment === 'insurance' && order.insurance) return `Covered by ${order.insurance.company}`;
  if (order.payment === 'card') return 'Card';
  return order.insurance ? `Cash (${order.insurance.company} discount)` : 'Cash';
}

/** What an order stores about the policy used, or undefined when none was used. */
export function orderInsurance(serviceId: ServiceId, optionId: string, ins: Insurance | undefined, use = true, now = new Date()): OrderInsurance | undefined {
  if (!use || !ins || !insuranceActive(ins, now)) return undefined;
  return { company: ins.company, policyNumber: ins.policyNumber, benefit: insuranceBenefit(serviceId, optionId) };
}
