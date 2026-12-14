// Shared helpers for the SaaS API routes (worker B). Not a route file.
// Bodies are snake_case per SAAS_CONTRACT.md; a few camelCase aliases are
// accepted so client forms in either spelling work. All domain rules live
// in lib/saas.ts — these schemas only shape/validate input.
import { z } from "zod";
import { ApiError } from "@/lib/errors";
import type { SessionUser } from "@/lib/auth";

/** Route-param id: non-numeric / non-positive ids are a plain 404, the same
 *  as an ownership failure (never leak which ids exist). */
export function parseIdParam(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new ApiError(404, "Not found");
  return id;
}

/** Merchant argument shape lib/saas.ts expects (requestInvoice/checkout). */
export function merchantArg(user: SessionUser) {
  return { id: user.id, name: user.name, email: user.email, business_name: user.businessName };
}

/** Entitlement argument shape lib/saas.ts expects. */
export function entitlementArg(user: SessionUser) {
  return { id: user.id, role: user.role, is_active: user.isActive };
}

/** Positive integer id from a JSON body (number or numeric string). */
export const positiveInt = z
  .union([z.number(), z.string().regex(/^\d+$/)])
  .transform((v) => Number(v))
  .refine((v) => Number.isInteger(v) && v > 0, "Must be a positive integer");

const minorAmount = z
  .union([z.number(), z.string().regex(/^\d+$/)])
  .transform((v) => Number(v))
  .refine((v) => Number.isInteger(v) && v >= 0, "Must be a non-negative integer (minor units)");

/** Optional text where "" (empty form field) means null. */
function nullableText(max: number) {
  return z
    .string()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v == null || v.trim() === "" ? null : v.trim()));
}

export const planSchema = z
  .object({
    name: z.string().trim().min(1).max(255),
    slug: z.string().trim().min(1).max(255)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must be lowercase letters, numbers and hyphens"),
    description: nullableText(2000),
    trial_eligible: z.boolean().optional(),
    trialEligible: z.boolean().optional(),
    is_active: z.boolean().optional(),
    isActive: z.boolean().optional(),
    sort_order: z.number().int().min(0).max(100000).optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    monthly_amount_minor: minorAmount.optional(),
    monthlyAmountMinor: minorAmount.optional(),
    yearly_amount_minor: minorAmount.optional(),
    yearlyAmountMinor: minorAmount.optional(),
    entitlements: z.record(z.string(), z.unknown()).optional(),
  })
  .transform((d) => ({
    name: d.name,
    slug: d.slug,
    description: d.description,
    trial_eligible: d.trial_eligible ?? d.trialEligible ?? true,
    is_active: d.is_active ?? d.isActive ?? true,
    sort_order: d.sort_order ?? d.sortOrder ?? 0,
    monthly_amount_minor: d.monthly_amount_minor ?? d.monthlyAmountMinor ?? 0,
    yearly_amount_minor: d.yearly_amount_minor ?? d.yearlyAmountMinor ?? 0,
    entitlements: d.entitlements ?? {},
  }));

const bps = z.number().int().min(0).max(10000).optional();

export const billingSettingsSchema = z
  .object({
    payment_instructions: nullableText(5000),
    paymentInstructions: nullableText(5000),
    legal_name: nullableText(255),
    legalName: nullableText(255),
    legal_address: nullableText(2000),
    legalAddress: nullableText(2000),
    gstin: nullableText(15),
    tax_mode: z.string().trim().min(1).max(16).optional(),
    taxMode: z.string().trim().min(1).max(16).optional(),
    cgst_bps: bps,
    cgstBps: bps,
    sgst_bps: bps,
    sgstBps: bps,
    igst_bps: bps,
    igstBps: bps,
    contact_email: z.string().trim().max(255).nullable().optional()
      .transform((v) => (v == null || v === "" ? null : v))
      .refine((v) => v === null || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v), "Invalid email"),
    contactEmail: z.string().trim().max(255).nullable().optional()
      .transform((v) => (v == null || v === "" ? null : v)),
    contact_phone: nullableText(40),
    contactPhone: nullableText(40),
  })
  .transform((d) => ({
    payment_instructions: d.payment_instructions ?? d.paymentInstructions ?? null,
    legal_name: d.legal_name ?? d.legalName ?? null,
    legal_address: d.legal_address ?? d.legalAddress ?? null,
    gstin: d.gstin ?? null,
    tax_mode: d.tax_mode ?? d.taxMode ?? "none",
    cgst_bps: d.cgst_bps ?? d.cgstBps ?? 0,
    sgst_bps: d.sgst_bps ?? d.sgstBps ?? 0,
    igst_bps: d.igst_bps ?? d.igstBps ?? 0,
    contact_email: d.contact_email ?? d.contactEmail ?? null,
    contact_phone: d.contact_phone ?? d.contactPhone ?? null,
  }));

export const reasonSchema = (max = 1000) => z.string().trim().min(1).max(max);
