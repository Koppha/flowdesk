import type { AuthedRequest } from "./auth.js";
import { hasFeatureAccess } from "./auth.js";
import { getViewerDivisionScope } from "./divisionScope.js";
import { isCompensationFinanceSection } from "./financeAuthority.js";

// Roles & Permissions row "Deductions, Refundable & View Clearances: every
// company". Whoever is ticked there sees every company's rows on those pages
// (and the Salary Advances report), not just their own company's - e.g. HR
// Operations, who are MNO staff but follow up SEFS clearances too. Seeing is
// all it gives: recording a deduction or refund stays Finance's.
export const ALL_COMPANIES_FEATURE = "finance_lists_all_companies";
const ALL_COMPANIES_DEFAULTS = ["ADMIN"];

/**
 * The companies (divisions.name) a viewer may see on Deductions, Refundable,
 * View Clearances and the Salary Advances report, or null for every company:
 * ADMIN, Finance authority (records them for every company), or the
 * "every company" permission row above.
 */
export async function financeListScope(req: AuthedRequest): Promise<string[] | null> {
  const { userId, role, sectionId } = req.user!;
  if (role === "ADMIN") return null;
  if (await isCompensationFinanceSection(sectionId, userId)) return null;
  if (await hasFeatureAccess(userId, role, ALL_COMPANIES_FEATURE, ALL_COMPANIES_DEFAULTS)) return null;
  return getViewerDivisionScope(userId, false);
}

// Roles & Permissions row "Clearances: see every clearance (view only)":
// every clearance, as administrators see them - the Approval Inbox's view
// list, opening any clearance, and every company on View Clearances.
export const CLEARANCES_VIEW_ALL_FEATURE = "clearances_view_all";
export const CLEARANCES_VIEW_ALL_DEFAULTS = ["ADMIN", "Section: Treasury & Financial Accounting"];
export function seesAllClearances(userId: string, role: string): Promise<boolean> {
  return hasFeatureAccess(userId, role, CLEARANCES_VIEW_ALL_FEATURE, CLEARANCES_VIEW_ALL_DEFAULTS).catch(() => false);
}

// Roles & Permissions row "Advances: see every advance (view only)": the
// Advance Requests report (every advance, with who it is waiting with) and
// opening any advance - e.g. Treasury & Financial Accounting, the HOD over
// Treasury and the CFO (Dec 2026).
export const ADVANCES_VIEW_ALL_FEATURE = "advances_view_all";
export const ADVANCES_VIEW_ALL_DEFAULTS = ["ADMIN", "Section: Treasury & Financial Accounting", "Treasury Management"];
export function seesAllAdvances(userId: string, role: string): Promise<boolean> {
  return hasFeatureAccess(userId, role, ADVANCES_VIEW_ALL_FEATURE, ADVANCES_VIEW_ALL_DEFAULTS).catch(() => false);
}
