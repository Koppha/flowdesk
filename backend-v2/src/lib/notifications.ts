import { filterEmailRecipients } from "./pushTokens.js";
import nodemailer from "nodemailer";
import { smsForEmail } from "./sms.js";
import { env } from "../config/env.js";
import { query } from "./db.js";
import { logger, serializeError } from "./logger.js";
import { buildOnboardingMessage } from "./onboardingTemplates.js";
import { createEmailActionToken, buildEmailActionUrl } from "./emailActionTokens.js";
import { pushForEmail, sendPushToUser } from "./push.js";

type Role = "MANAGER" | "HOD" | "EXCO" | "FINANCE" | "CEO" | "ADMIN";

// ─── Transport: Microsoft Teams Incoming Webhook ─────────────────────────────

type TeamsFact = { name: string; value: string };

interface TeamsCard {
  title: string;
  summary: string;
  subtitle?: string;
  facts: TeamsFact[];
  /** Hex color without # — default blue */
  color?: string;
}

async function sendTeamsCard(card: TeamsCard): Promise<void> {
  if (!env.TEAMS_ENABLED || !env.TEAMS_WEBHOOK_URL) return;
  // Power Automate HTTP trigger — send plain JSON; the flow parses and posts to Teams
  const payload = {
    title:     card.title,
    message:   card.subtitle || card.summary,
    summary:   card.summary,
    color:     card.color || "1d4ed8",
    facts:     card.facts,
    actionUrl: env.APP_URL,
    timestamp: new Date().toISOString()
  };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(env.TEAMS_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Power Automate trigger responded with HTTP ${response.status}`);
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Transport: HTTP Email API ────────────────────────────────────────────────

function textToHtml(text: string, opts: { brand?: string; footerText?: string } = {}): string {
  const brand = opts.brand || "FlowDesk";
  const footerText = opts.footerText || "This is an automated notification from FlowDesk. Please do not reply to this email.";
  // Not CORS_ORIGIN - that's often a comma-separated list of allowed
  // origins (see app.ts), which breaks as a single clickable link/href.
  // APP_URL is always exactly one hostname.
  const loginUrl = env.APP_URL;
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const lines = text.split("\n");
  // First line is "FlowDesk", second is the title — strip them; the HTML wrapper handles branding
  const titleLine = lines[1] || "";
  const body = lines.slice(2).join("\n").trim();

  // Build rows of the detail table from lines containing " : "
  const contentLines = body.split("\n");
  const htmlLines: string[] = [];
  let inDetails = false;
  let detailRows: string[] = [];

  function flushDetails() {
    if (!detailRows.length) return;
    htmlLines.push(
      `<table style="border-collapse:collapse;width:100%;margin:16px 0">` +
      detailRows.join("") +
      `</table>`
    );
    detailRows = [];
    inDetails = false;
  }

  for (const line of contentLines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inDetails) flushDetails();
      htmlLines.push(`<div style="height:12px"></div>`);
      continue;
    }
    // Detect detail rows: "Key    : Value"
    const detailMatch = trimmed.match(/^([^:]+?)\s*:\s+(.*)$/);
    if (detailMatch && !trimmed.startsWith("Login:") && !trimmed.startsWith("EmailAction:") && !trimmed.startsWith("This is")) {
      inDetails = true;
      const key = esc(detailMatch[1].trim());
      const val = esc(detailMatch[2].trim()) || "—";
      detailRows.push(
        `<tr>` +
        `<td style="padding:6px 12px 6px 0;color:#6b7280;white-space:nowrap;font-size:13px;width:1%">${key}</td>` +
        `<td style="padding:6px 0;font-weight:600;font-size:13px">${val}</td>` +
        `</tr>`
      );
      continue;
    }
    if (inDetails) flushDetails();

    // Login link → button
    if (trimmed.startsWith("Login:")) {
      htmlLines.push(
        `<div style="margin:20px 0">` +
        `<a href="${loginUrl}" style="background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 24px;border-radius:6px;font-size:14px;font-weight:600;display:inline-block">` +
        `Log in to FlowDesk` +
        `</a></div>`
      );
      continue;
    }

    // Email-approve/reject link → button
    if (trimmed.startsWith("EmailAction:")) {
      const actionUrl = trimmed.slice("EmailAction:".length).trim();
      htmlLines.push(
        `<div style="margin:8px 0 20px">` +
        `<a href="${esc(actionUrl)}" style="background:#16a34a;color:#fff;text-decoration:none;padding:10px 24px;border-radius:6px;font-size:14px;font-weight:600;display:inline-block">` +
        `Approve or Reject by Email` +
        `</a></div>`
      );
      continue;
    }
    if (trimmed.startsWith("This is an automated")) continue; // moved to footer
    if (trimmed.startsWith("Hello ")) {
      htmlLines.push(`<p style="margin:0 0 12px;font-size:15px">${esc(trimmed)}</p>`);
      continue;
    }
    htmlLines.push(`<p style="margin:0 0 10px">${esc(trimmed)}</p>`);
  }
  if (inDetails) flushDetails();

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:Arial,sans-serif;font-size:14px;color:#1a1a1a">
  <div style="max-width:600px;margin:32px auto;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,.1)">
    <div style="background:#1d4ed8;padding:18px 28px;display:flex;align-items:center;gap:10px">
      <span style="color:#fff;font-size:20px;font-weight:700;letter-spacing:.5px">${esc(brand)}</span>
    </div>
    <div style="padding:28px">
      <h2 style="margin:0 0 20px;font-size:16px;font-weight:700;color:#111;text-transform:uppercase;letter-spacing:.5px">${esc(titleLine)}</h2>
      ${htmlLines.join("\n      ")}
    </div>
    <div style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:14px 28px;font-size:12px;color:#6b7280">
      ${esc(footerText)}
    </div>
  </div>
</body>
</html>`;
}

async function sendViaEmailApi(recipient: string, subject: string, body: string, html?: string): Promise<void> {
  const baseUrl = env.EMAIL_API_BASE_URL.replace(/\/$/, "");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), env.EMAIL_API_TIMEOUT_MS);
  try {
    const response = await fetch(`${baseUrl}/sent_email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ Body: html ?? textToHtml(body), Subject: subject, Recipient: recipient, Attachment: "", Importance: "High", Priority: "High" }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Email API responded with HTTP ${response.status}`);
    const text = (await response.text()).trim().toLowerCase().replace(/^"(.*)"$/, "$1");
    if (text && text !== "true" && text !== "ok") throw new Error(`Email API returned unexpected response: ${text}`);
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Transport: SMTP fallback ─────────────────────────────────────────────────

let smtpTransporter: nodemailer.Transporter | null = null;

function getSmtpTransporter() {
  if (!env.SMTP_ENABLED || !env.SMTP_HOST || !env.SMTP_PORT || !env.SMTP_FROM) return null;
  if (!smtpTransporter) {
    smtpTransporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined
    });
  }
  return smtpTransporter;
}

async function sendViaSmtp(to: string[], subject: string, text: string, html?: string): Promise<void> {
  const mailer = getSmtpTransporter();
  if (!mailer || to.length === 0) return;
  await mailer.sendMail({
    from: env.SMTP_FROM,
    to: to.join(", "),
    subject,
    text,
    ...(html ? { html } : {}),
    headers: {
      "Importance": "High",
      "X-Priority": "1",
      "X-MS-Exchange-Organization-SCL": "-1"
    }
  });
}

// ─── Unified send ─────────────────────────────────────────────────────────────

async function sendMail(args: { to: string[]; subject: string; text: string; emailOnly?: boolean }): Promise<void> {
  if (!args.emailOnly) {
    // The same notification as a short SMS to recipients with a phone number
    // (when switched on under Settings > SMS notifications). Sent first and on
    // its own, so it still goes out when the email service is down.
    void smsForEmail(args.to, args.subject);
    // And as a push to FlowDesk Mobile (lib/push.ts) - also for people who
    // switched email off, so it goes before that filter.
    void pushForEmail(args.to, args.subject, args.text);
  }
  // Recipients who switched email notifications off (FlowDesk Mobile > Profile).
  // A subject is one line: the email API rejects line breaks ("not in the form
  // required for a subject"), and some are built from multi-line user text
  // such as a Change Request's description.
  args = { ...args, to: await filterEmailRecipients(args.to), subject: args.subject.replace(/\s+/g, " ").trim() };
  if (args.to.length === 0) return;
  if (env.EMAIL_API_ENABLED) {
    for (const recipient of args.to) {
      await sendViaEmailApi(recipient, args.subject, args.text);
    }
    return;
  }
  if (env.SMTP_ENABLED) {
    await sendViaSmtp(args.to, args.subject, args.text);
  }
}

// For people outside FlowDesk (e.g. Service Contracts customers): their own
// brand in the header, no "Log in to FlowDesk" button, and none of
// sendMail's SMS/push fan-out or email-off filtering (those look up FlowDesk
// users). Throws when the mail service refuses, so callers can log it.
export async function sendDirectMail(args: { to: string; subject: string; text: string; brand?: string; footerText?: string }): Promise<void> {
  const subject = args.subject.replace(/\s+/g, " ").trim();
  const html = textToHtml(args.text, { brand: args.brand, footerText: args.footerText });
  const plain = args.text.split("\n").slice(2).join("\n").trim();
  if (env.EMAIL_API_ENABLED) return sendViaEmailApi(args.to, subject, plain, html);
  if (env.SMTP_ENABLED) return sendViaSmtp([args.to], subject, plain, html);
  throw new Error("No email service is switched on");
}

// ─── Recipient helpers ────────────────────────────────────────────────────────

async function getRecipients(role: Role, department?: string | null) {
  const rows = await query<{ email: string; full_name: string | null }>(
    `SELECT email, full_name
       FROM users
      WHERE role = $1
        AND is_active = true
        AND ($2::text IS NULL OR trim(coalesce(department, '')) = trim($2))
      ORDER BY full_name NULLS LAST, email`,
    [role, department?.trim() || null]
  );
  return rows.filter((r) => r.email);
}

// Used by the generic Advance/Clearance workflow's FINANCE step. Shares the
// same admin-assigned is_compensation_finance section flag as
// getCompensationFinanceRecipients below (formerly a separate legacy
// free-text department === 'finance' match, which silently excluded any
// company whose finance unit wasn't literally named "Finance" - e.g. SEFS's
// "Finance Operations" - from ever being notified of a pending FINANCE step).
async function getFinanceRecipients() {
  return getCompensationFinanceRecipients();
}

// Standby/Overtime compensation-claim Finance authority — mirrors
// isCompensationFinanceUser (lib/financeAuthority.ts): whichever
// Departments (sections table) an admin has flagged, via users.section_id.
async function getCompensationFinanceRecipients() {
  const rows = await query<{ email: string; full_name: string | null }>(
    `SELECT u.email, u.full_name
       FROM users u
       JOIN sections s ON s.id = u.section_id
      WHERE u.is_active = true AND s.is_compensation_finance = true
      ORDER BY u.full_name NULLS LAST, u.email`,
    []
  );
  return rows.filter((r) => r.email);
}

async function getAssignedDepartmentOwnerRecipients(
  department: string | null,
  ownerColumn: "manager_user_id" | "exco_user_id"
) {
  if (!department?.trim()) return [];
  const rows = await query<{ email: string; full_name: string | null }>(
    `SELECT owner.email, owner.full_name
       FROM departments d
       JOIN users owner ON owner.id = d.${ownerColumn}
      WHERE lower(trim(d.name)) = lower(trim($1))
        AND owner.is_active = true
      LIMIT 1`,
    [department]
  );
  return rows.filter((r) => r.email);
}

// ─── Email template helpers ───────────────────────────────────────────────────

function header(title: string) {
  // Line 0: "FlowDesk" (brand — stripped by textToHtml and placed in the header bar)
  // Line 1: title     (placed as the <h2> in the HTML version)
  return [`FlowDesk`, title].join("\n");
}

function footer() {
  // APP_URL, not CORS_ORIGIN - the latter is often a comma-separated list
  // of allowed origins (see app.ts), which isn't a single valid link.
  // textToHtml converts "Login: <url>" into a blue button.
  return `Login: ${env.APP_URL}\nThis is an automated notification. Please do not reply.`;
}

function detailBlock(rows: [string, string | null | undefined][]) {
  const pad = Math.max(...rows.map(([k]) => k.length));
  // "Key    : Value" format — textToHtml detects these and renders them as a table
  return rows.map(([k, v]) => `${k.padEnd(pad)} : ${v || "—"}`).join("\n");
}

// Mirrors frontend/src/constants.ts's CURRENCIES table so email/Teams amounts
// use the same symbol as the UI instead of always assuming Loti.
const CURRENCY_SYMBOLS: Record<string, string> = {
  LSL: "M", ZAR: "R", USD: "$", EUR: "€", GBP: "£",
  BWP: "P", MZN: "MT", ZMW: "K", NAD: "N$", MWK: "MK"
};

// A request always sticks with the currency it was requested in — never a
// hardcoded default — so callers must resolve and pass it through explicitly.
// Falls back to LSL only when no currency could be resolved (e.g. non-travel
// advance types that have no associated travel_types row).
function fmt(amount: number, currency?: string | null) {
  const code = currency || "LSL";
  const symbol = CURRENCY_SYMBOLS[code] || code;
  return `${symbol} ${Number(amount).toLocaleString("en-LS", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function statusLabel(status: string) {
  return status.replace(/_/g, " ");
}

// Human-friendly label for an advance request type, used in email subjects so
// recipients can tell at a glance what kind of request the email is about
// (e.g. "Salary Advance", "Loan Advance", "Local Travel Advance").
function advanceTypeLabel(code: string) {
  const upper = (code || "").toUpperCase();
  if (upper === "SALARY") return "Salary Advance";
  if (upper === "LOAN") return "Loan Advance";
  return `${code.replace(/_/g, " ")} Advance`;
}

// ─── notifyAdvanceTask ────────────────────────────────────────────────────────

export async function notifyAdvanceTask(args: {
  advanceId: string;
  status: string;
  advanceType: string;
  requesterName: string | null;
  requesterEmail?: string | null;
  department: string | null;
  requestedTotal: number;
  approvedTotal?: number;
  currency?: string | null;
  comments?: string | null;
  // Extra, non-travel-table cost the requester added on top of the computed
  // travel total (e.g. a conference fee) - shown as its own line so an
  // approver isn't left guessing why the total is higher than the trip lines add up to.
  extraCostAmount?: number | null;
  extraCostDescription?: string | null;
  // The specific approver for the next workflow step (workflow-driven advances).
  // When provided, this takes priority over the legacy role-based lookup.
  nextApprover?: { id?: string | null; name: string | null; email: string | null; title: string | null } | null;
  // The workflow step order nextApprover is being asked to act on — required
  // to mint a one-click email-approve/reject link bound to that exact step.
  stepOrder?: number;
  // A follow-up nudge (POST /advances/:id/remind) rather than the original
  // notification for this step — same action link, different subject/wording,
  // and never re-notifies the requester (they already know, they just clicked
  // remind).
  isReminder?: boolean;
}) {
  const requester = args.requesterName || "Requester";
  const department = args.department || null;

  // Where the request is now. The advance's status is only a rough bucket by
  // position type - every HOD/EXCO/CEO step is "COUNTERSIGNED", a Manager-type
  // step (including a capture step) is "SUBMITTED" - so it read "COUNTERSIGNED"
  // to the EXCO, the CFO and the requester alike. Name the step instead.
  const waitingFor = !args.nextApprover ? null
    : args.nextApprover.title && args.nextApprover.name && args.nextApprover.title.includes(args.nextApprover.name)
      ? args.nextApprover.title // e.g. "Capture - Limakatso Peshoane"
      : [args.nextApprover.title, args.nextApprover.name].filter(Boolean).join(" – ") || null;
  const inProgress = Boolean(waitingFor) && ["SUBMITTED", "COUNTERSIGNED", "HR_OFFICER"].includes(args.status);
  const statusText = inProgress ? `Awaiting ${waitingFor}` : statusLabel(args.status);

  // ── Determine who the next approver role is (legacy fallback) ──────────────
  let role: Role | null = null;
  if (args.status === "SUBMITTED")            role = "MANAGER";
  if (args.status === "COUNTERSIGNED")        role = "HOD";
  if (args.status === "HR_OFFICER")           role = "FINANCE";
  if (args.status === "APPROVED")             role = "FINANCE";

  const details = detailBlock([
    ["Requester",   requester],
    ["Division",  department],
    ["Type",        args.advanceType.replace(/_/g, " ")],
    ["Amount",      fmt(args.requestedTotal, args.currency)],
    ...(Number(args.extraCostAmount || 0) > 0
      ? [["Extra Cost", `${fmt(Number(args.extraCostAmount), args.currency)}${args.extraCostDescription ? ` — ${args.extraCostDescription}` : ""}`] as [string, string]]
      : []),
    ["Status",      statusText],
    ...(args.comments ? [["Comments", args.comments] as [string, string]] : [])
  ]);

  // ── Notify approver ────────────────────────────────────────────────────────
  if (args.nextApprover?.email) {
    try {
      const roleLabel = args.nextApprover.title || "Approver";
      let emailActionLine = "";
      if (args.nextApprover.id && args.stepOrder !== undefined) {
        try {
          const token = await createEmailActionToken({
            userId: args.nextApprover.id, docType: "ADVANCE", docId: args.advanceId, stepOrder: args.stepOrder
          });
          emailActionLine = `EmailAction: ${buildEmailActionUrl(token)}\n`;
        } catch (e) {
          logger.warn("advance_email_action_token_failed", { advance_id: args.advanceId, error: serializeError(e) });
        }
      }
      const approverMsg = [
        header(args.isReminder ? `ADVANCE REQUEST — REMINDER` : `ADVANCE REQUEST — ACTION REQUIRED`),
        ``,
        `Hello ${args.nextApprover.name || ""},`.trim(),
        ``,
        args.isReminder
          ? `This is a follow-up reminder — an advance request is still awaiting your ${roleLabel} approval.`
          : `An advance request requires your ${roleLabel} approval.`,
        ``,
        details,
        ``,
        emailActionLine,
        `Please log in to review and take action on this request.`,
        ``,
        footer()
      ].join("\n");

      await sendMail({
        to: [args.nextApprover.email],
        subject: `${args.isReminder ? "[Reminder]" : "[Action Required]"} ${advanceTypeLabel(args.advanceType)} awaiting ${roleLabel} approval`,
        text: approverMsg
      });

      sendTeamsCard({
        title: args.isReminder ? "Advance Request — Reminder" : "Advance Request — Action Required",
        summary: `Advance request from ${requester} awaiting ${roleLabel} approval`,
        subtitle: `Requires ${roleLabel} action`,
        color: "f59e0b",
        facts: [
          { name: "Requester", value: requester },
          { name: "Division", value: department || "—" },
          { name: "Type", value: args.advanceType.replace(/_/g, " ") },
          { name: "Amount", value: fmt(args.requestedTotal, args.currency) },
          { name: "Status", value: statusText },
          ...(args.comments ? [{ name: "Comments", value: args.comments }] : [])
        ]
      }).catch((e) => logger.warn("teams_advance_approver_failed", { error: serializeError(e) }));

      if (args.nextApprover.id) {
        void sendPushToUser(args.nextApprover.id, {
          title: args.isReminder ? "Advance reminder" : "Advance awaiting your approval",
          body: `${requester} — ${fmt(args.requestedTotal, args.currency)}`,
          data: { docType: "ADVANCE", docId: args.advanceId }
        });
      }
    } catch (error) {
      logger.warn("advance_approver_notification_failed", {
        advance_id: args.advanceId, status: args.status, error: serializeError(error)
      });
    }
  } else if (role) {
    try {
      const approverRecipients =
        args.status === "SUBMITTED"
          ? await getAssignedDepartmentOwnerRecipients(department, "manager_user_id")
          : role === "FINANCE"
            ? await getFinanceRecipients()
            : await getRecipients(role, department);

      if (approverRecipients.length > 0) {
        const roleLabel = role.replace(/_/g, " ");
        const approverMsg = [
          header(`ADVANCE REQUEST — ACTION REQUIRED`),
          ``,
          `Hello,`,
          ``,
          `An advance request requires your ${roleLabel} approval.`,
          ``,
          details,
          ``,
          `Please log in to review and take action on this request.`,
          ``,
          footer()
        ].join("\n");

        await sendMail({
          to: approverRecipients.map((r) => r.email),
          subject: `[Action Required] ${advanceTypeLabel(args.advanceType)} awaiting ${roleLabel} approval`,
          text: approverMsg
        });

        sendTeamsCard({
          title: "Advance Request — Action Required",
          summary: `Advance request from ${requester} awaiting ${roleLabel} approval`,
          subtitle: `Requires ${roleLabel} action`,
          color: "f59e0b",
          facts: [
            { name: "Requester", value: requester },
            { name: "Division", value: department || "—" },
            { name: "Type", value: args.advanceType.replace(/_/g, " ") },
            { name: "Amount", value: fmt(args.requestedTotal, args.currency) },
            { name: "Status", value: statusText },
            ...(args.comments ? [{ name: "Comments", value: args.comments }] : [])
          ]
        }).catch((e) => logger.warn("teams_advance_approver_failed", { error: serializeError(e) }));
      }
    } catch (error) {
      logger.warn("advance_approver_notification_failed", {
        advance_id: args.advanceId, status: args.status, error: serializeError(error)
      });
    }
  }

  // ── Notify requester of status update ─────────────────────────────────────
  if (args.requesterEmail) {
    try {
      const requesterMessages: Record<string, string> = {
        SUBMITTED:            `Your advance request has been submitted and is awaiting manager approval.`,
        COUNTERSIGNED:        `Your advance request has been approved by your manager and is now pending HOD / EXCO review.`,
        HR_OFFICER:           `Your advance request has been approved and is being processed for payment.`,
        APPROVED:             `Great news! Your advance request has been fully approved and forwarded to Finance for payment.`,
        REJECTED:             `Your advance request has been reviewed and unfortunately has been rejected.${args.comments ? `\n\nReason: ${args.comments}` : ""}`,
        DRAFT:                `Your advance request has been sent back for correction.${args.comments ? `\n\nReason: ${args.comments}` : ""}`
      };

      const statusMsg = inProgress
        ? (args.stepOrder === 0
            ? `Your advance request has been submitted and is now with ${waitingFor}.`
            : `Your advance request is moving through approval and is now with ${waitingFor}.`)
        : requesterMessages[args.status];
      if (!statusMsg) return;

      const typeLabel = advanceTypeLabel(args.advanceType);
      const subject =
        args.status === "APPROVED"  ? `[Approved] Your ${typeLabel} has been approved` :
        args.status === "REJECTED"  ? `[Rejected] Your ${typeLabel} has been rejected` :
        inProgress ? `${args.stepOrder === 0 ? "[Submitted]" : "[Update]"} ${typeLabel} — now with ${waitingFor}` :
        `[Update] ${typeLabel} status — ${statusLabel(args.status)}`;

      const requesterMsg = [
        header(`ADVANCE REQUEST — STATUS UPDATE`),
        ``,
        `Hello ${requester},`,
        ``,
        statusMsg,
        ``,
        details,
        ``,
        footer()
      ].join("\n");

      await sendMail({
        to: [args.requesterEmail],
        subject,
        text: requesterMsg
      });

      const statusColor: Record<string, string> = {
        APPROVED: "16a34a", REJECTED: "dc2626"
      };
      sendTeamsCard({
        title: "Advance Request — Status Update",
        summary: subject,
        subtitle: `Update for ${requester}`,
        color: statusColor[args.status] || "3b82f6",
        facts: [
          { name: "Requester", value: requester },
          { name: "Division", value: department || "—" },
          { name: "Type", value: args.advanceType.replace(/_/g, " ") },
          { name: "Amount", value: fmt(args.requestedTotal, args.currency) },
          { name: "Status", value: statusText },
          ...(args.comments ? [{ name: "Comments", value: args.comments }] : [])
        ]
      }).catch((e) => logger.warn("teams_advance_requester_failed", { error: serializeError(e) }));
    } catch (error) {
      logger.warn("advance_requester_notification_failed", {
        advance_id: args.advanceId, status: args.status, error: serializeError(error)
      });
    }
  }
}

// ─── notifyAdvancePaymentDeclined ─────────────────────────────────────────────
// The Payment Officer declining at the Mark Paid step doesn't just affect the
// requester - whoever already captured the request's details, and whoever
// booked its accommodation, both did work that may now need redoing (or at
// least need to know the payment didn't go through), so they're notified
// alongside the requester rather than only the requester finding out.

export async function notifyAdvancePaymentDeclined(args: {
  advanceId: string;
  advanceType: string;
  requesterName: string | null;
  department: string | null;
  requestedTotal: number;
  currency?: string | null;
  comments: string;
  recipients: Array<{ name: string | null; email: string | null; role: "Capture" | "Accommodation" }>;
}) {
  const requester = args.requesterName || "Requester";
  const details = detailBlock([
    ["Requester",  requester],
    ["Division", args.department],
    ["Type",       args.advanceType.replace(/_/g, " ")],
    ["Amount",     fmt(args.requestedTotal, args.currency)],
    ["Comments",   args.comments]
  ]);

  for (const r of args.recipients) {
    if (!r.email) continue;
    try {
      const msg = [
        header(`ADVANCE REQUEST — PAYMENT DECLINED`),
        ``,
        `Hello ${r.name || ""}`.trim() + `,`,
        ``,
        `The Payment Officer has declined this advance request at the payment step. You previously actioned its ${r.role === "Capture" ? "Capture" : "Accommodation"} step, so you're being notified in case it needs to be redone.`,
        ``,
        details,
        ``,
        footer()
      ].join("\n");
      await sendMail({
        to: [r.email],
        subject: `[Payment Declined] ${advanceTypeLabel(args.advanceType)} for ${requester}`,
        text: msg
      });
    } catch (error) {
      logger.warn("advance_payment_declined_notification_failed", {
        advance_id: args.advanceId, recipient: r.email, error: serializeError(error)
      });
    }
  }
}

// ─── notifyAdvancePaid ────────────────────────────────────────────────────────

export async function notifyAdvancePaid(args: {
  advanceId: string;
  requesterName: string | null;
  requesterEmail: string | null;
  department: string | null;
  advanceType: string;
  approvedTotal: number;
  currency?: string | null;
  paidReference?: string | null;
}) {
  if (!args.requesterEmail) return;
  try {
    const requester = args.requesterName || "Requester";
    const details = detailBlock([
      ["Requester",  requester],
      ["Division", args.department],
      ["Type",       args.advanceType.replace(/_/g, " ")],
      ["Amount",     fmt(args.approvedTotal, args.currency)],
      ["Status",     "PAID"],
      ...(args.paidReference ? [["Reference", args.paidReference] as [string, string]] : [])
    ]);

    const body = [
      header(`ADVANCE REQUEST — PAYMENT PROCESSED`),
      ``,
      `Hello ${requester},`,
      ``,
      `Your advance request has been processed and payment has been made.`,
      `Please check your account.`,
      ``,
      details,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: [args.requesterEmail],
      subject: `[Paid] Your ${advanceTypeLabel(args.advanceType)} payment has been processed`,
      text: body
    });

    sendTeamsCard({
      title: "Advance Request — Payment Processed",
      summary: `Advance payment processed for ${requester}`,
      subtitle: "Payment has been made",
      color: "16a34a",
      facts: [
        { name: "Requester", value: requester },
        { name: "Division", value: args.department || "—" },
        { name: "Type", value: args.advanceType.replace(/_/g, " ") },
        { name: "Amount", value: fmt(args.approvedTotal, args.currency) },
        { name: "Status", value: "PAID" },
        ...(args.paidReference ? [{ name: "Reference", value: args.paidReference }] : [])
      ]
    }).catch((e) => logger.warn("teams_advance_paid_failed", { error: serializeError(e) }));
  } catch (error) {
    logger.warn("advance_paid_notification_failed", {
      advance_id: args.advanceId, error: serializeError(error)
    });
  }
}

// ─── notifyAdvancePaymentRecalled ───────────────────────────────────────────────

export async function notifyAdvancePaymentRecalled(args: {
  advanceId: string;
  requesterName: string | null;
  requesterEmail: string | null;
  department: string | null;
  advanceType: string;
  approvedTotal: number;
  currency?: string | null;
  priorPaidReference?: string | null;
  comments: string;
}) {
  if (!args.requesterEmail) return;
  try {
    const requester = args.requesterName || "Requester";
    const details = detailBlock([
      ["Requester",  requester],
      ["Division", args.department],
      ["Type",       args.advanceType.replace(/_/g, " ")],
      ["Amount",     fmt(args.approvedTotal, args.currency)],
      ...(args.priorPaidReference ? [["Previous Reference", args.priorPaidReference] as [string, string]] : []),
      ["Reason",     args.comments]
    ]);

    const body = [
      header(`ADVANCE REQUEST — PAYMENT RECALLED`),
      ``,
      `Hello ${requester},`,
      ``,
      `Payment for this advance request has been recalled by the Payment Officer and has not gone through. It has been placed back into the payment queue and will be reprocessed.`,
      `If you already saw funds reflected in your account, please do not treat this as final until you receive a new payment confirmation.`,
      ``,
      details,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: [args.requesterEmail],
      subject: `[Payment Recalled] Your ${advanceTypeLabel(args.advanceType)} payment has been reversed`,
      text: body
    });

    sendTeamsCard({
      title: "Advance Request — Payment Recalled",
      summary: `Advance payment recalled for ${requester}`,
      subtitle: "Reversed — awaiting reprocessing",
      color: "dc2626",
      facts: [
        { name: "Requester", value: requester },
        { name: "Division", value: args.department || "—" },
        { name: "Type", value: args.advanceType.replace(/_/g, " ") },
        { name: "Amount", value: fmt(args.approvedTotal, args.currency) },
        ...(args.priorPaidReference ? [{ name: "Previous Reference", value: args.priorPaidReference }] : []),
        { name: "Reason", value: args.comments }
      ]
    }).catch((e) => logger.warn("teams_advance_payment_recalled_failed", { error: serializeError(e) }));
  } catch (error) {
    logger.warn("advance_payment_recalled_notification_failed", {
      advance_id: args.advanceId, error: serializeError(error)
    });
  }
}

// ─── notifyAdvanceCancelled ───────────────────────────────────────────────────

export async function notifyAdvanceCancelled(args: {
  advanceId: string;
  requesterName: string | null;
  requesterEmail: string | null;
  department: string | null;
  advanceType: string;
  requestedTotal: number;
  currency?: string | null;
}) {
  if (!args.requesterEmail) return;
  try {
    const requester = args.requesterName || "Requester";
    const details = detailBlock([
      ["Requester",  requester],
      ["Division", args.department],
      ["Type",       args.advanceType.replace(/_/g, " ")],
      ["Amount",     fmt(args.requestedTotal, args.currency)],
      ["Status",     "CANCELLED"]
    ]);

    const body = [
      header(`ADVANCE REQUEST — CANCELLED`),
      ``,
      `Hello ${requester},`,
      ``,
      `Your advance request has been cancelled.`,
      `If you did not cancel this request, please contact your HR division.`,
      ``,
      details,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: [args.requesterEmail],
      subject: `[Cancelled] Your ${advanceTypeLabel(args.advanceType)} has been cancelled`,
      text: body
    });

    sendTeamsCard({
      title: "Advance Request — Cancelled",
      summary: `Advance request cancelled for ${requester}`,
      subtitle: "Your advance request has been cancelled",
      color: "6b7280",
      facts: [
        { name: "Requester", value: requester },
        { name: "Division", value: args.department || "—" },
        { name: "Type", value: args.advanceType.replace(/_/g, " ") },
        { name: "Amount", value: fmt(args.requestedTotal, args.currency) },
        { name: "Status", value: "CANCELLED" }
      ]
    }).catch((e) => logger.warn("teams_advance_cancelled_failed", { error: serializeError(e) }));
  } catch (error) {
    logger.warn("advance_cancelled_notification_failed", {
      advance_id: args.advanceId, error: serializeError(error)
    });
  }
}

// ─── notifyClaimTask ──────────────────────────────────────────────────────────

// Returns true when the claim is workflow-routed (so the legacy role lookup
// must not run), having emailed the current group step's people if any.
// Claims (a trip with no advance) share the clearance emails, under their
// own name: "Travel claim" wherever a clearance email says "Clearance claim".
async function sendClaimMail(claimId: string, mail: { to: string[]; subject: string; text: string }) {
  let kind = "CLEARANCE";
  try { kind = (await query<{ kind: string }>(`SELECT kind FROM clearance_claims WHERE id = $1`, [claimId]))[0]?.kind ?? "CLEARANCE"; } catch { /* keep the clearance wording */ }
  if (kind !== "CLAIM") return sendMail(mail);
  const r = (t: string) => t.replace(/CLEARANCE CLAIM/g, "TRAVEL CLAIM").replace(/Clearance Claim/g, "Travel Claim")
    .replace(/Clearance claim/g, "Travel claim").replace(/clearance claim/g, "travel claim").replace(/Trip clearance/g, "Travel claim");
  return sendMail({ ...mail, subject: r(mail.subject), text: r(mail.text) });
}

async function notifyWorkflowClaimGroupStep(
  args: { claimId: string; status: string; claimantName: string | null; isReminder?: boolean },
  details: string
): Promise<boolean> {
  const row = (await query<{ approval_chain: any; workflow_step_order: number | null }>(
    `SELECT approval_chain, workflow_step_order FROM clearance_claims WHERE id = $1`, [args.claimId]
  ))[0];
  const chain = Array.isArray(row?.approval_chain) ? row!.approval_chain : [];
  if (!chain.length) return false;
  // Only while it is actually waiting on someone - never for a rejection or
  // any other end state, which the claimant notices further down cover.
  const PENDING = ["SUBMITTED", "MANAGER_APPROVED", "EXCO_APPROVED", "HR_OFFICER", "FINANCE_VERIFIED"];
  if (!PENDING.includes(args.status)) return true;
  const step = chain[row!.workflow_step_order ?? 0];
  if (!step?.approval_group_name) return true;
  try {
    const { resolveGroupMemberIds } = await import("./workflowEngine.js");
    const ids: string[] = step.assigned_user_id ? [step.assigned_user_id] : await resolveGroupMemberIds(step.approval_group_name);
    if (!ids.length) return true;
    const recipients = await query<{ email: string }>(
      `SELECT email FROM users WHERE id = ANY($1::uuid[]) AND is_active = true AND email IS NOT NULL`, [ids]
    );
    if (!recipients.length) return true;
    const label = String(step.approval_group_name).replace(/^(Section|Team|Department): /, "");
    const body = [
      header(args.isReminder ? `CLEARANCE CLAIM — REMINDER` : `CLEARANCE CLAIM — ACTION REQUIRED`),
      ``,
      `Hello,`,
      ``,
      `A clearance claim from ${args.claimantName || "an employee"} is waiting for ${label} (${step.position_name || "next step"}).`,
      ``,
      details,
      ``,
      `Please log in to review and take action on this claim.`,
      ``,
      footer()
    ].join("\n");
    await sendClaimMail(args.claimId, {
      to: recipients.map((r) => r.email),
      subject: `[${args.isReminder ? "Reminder" : "Action Required"}] Clearance claim — ${label}`,
      text: body
    });
  } catch (error) {
    logger.warn("claim_group_step_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
  return true;
}

export async function notifyClaimTask(args: {
  claimId: string;
  status: string;
  claimantName: string | null;
  claimantEmail?: string | null;
  department: string | null;
  claimTotal: number;
  currency?: string | null;
  claimType?: string | null;
  // The specific approver for the next workflow step. When provided, this
  // takes priority over the legacy role-based recipient lookup.
  nextApprover?: { id?: string | null; name: string | null; email: string | null; title: string | null } | null;
  // The workflow step order nextApprover is being asked to act on — required
  // to mint a one-click email-approve/reject link bound to that exact step.
  stepOrder?: number;
  // A follow-up nudge (POST /claims/:id/remind) rather than the original
  // notification for this step — same action link, different subject/
  // wording, mirroring notifyAdvanceTask's isReminder.
  isReminder?: boolean;
}) {
  const claimant = args.claimantName || "Claimant";
  const department = args.department || null;
  const claimTypeLabel = args.claimType ? `${args.claimType.replace(/_/g, " ")} Clearance Claim` : "Clearance Claim";

  const details = detailBlock([
    ["Claimant",   claimant],
    ["Division", department],
    ["Amount",     fmt(args.claimTotal, args.currency)],
    ["Status",     statusLabel(args.status)]
  ]);

  // ── Settled: notify claimant directly ────────────────────────────────────
  if (args.status === "SETTLED") {
    if (!args.claimantEmail) return;
    try {
      const body = [
        header(`CLEARANCE CLAIM — SETTLED`),
        ``,
        `Hello ${claimant},`,
        ``,
        `Your clearance claim has been settled. Payment has been processed.`,
        `Please check your account.`,
        ``,
        details,
        ``,
        footer()
      ].join("\n");

      await sendClaimMail(args.claimId, {
        to: [args.claimantEmail],
        subject: `[Settled] Your ${claimTypeLabel} has been settled`,
        text: body
      });

      sendTeamsCard({
        title: "Clearance Claim — Settled",
        summary: `Clearance claim settled for ${claimant}`,
        subtitle: "Payment has been processed",
        color: "16a34a",
        facts: [
          { name: "Claimant", value: claimant },
          { name: "Division", value: department || "—" },
          { name: "Amount", value: fmt(args.claimTotal, args.currency) },
          { name: "Status", value: "SETTLED" }
        ]
      }).catch((e) => logger.warn("teams_claim_settled_failed", { error: serializeError(e) }));
    } catch (error) {
      logger.warn("claim_settled_notification_failed", {
        claim_id: args.claimId, error: serializeError(error)
      });
    }
    return;
  }

  // ── Notify approver (workflow-driven: specific approver known) ──────────────
  if (args.nextApprover?.email) {
    try {
      const roleLabel = args.nextApprover.title || "Approver";
      let emailActionLine = "";
      if (args.nextApprover.id && args.stepOrder !== undefined) {
        try {
          const token = await createEmailActionToken({
            userId: args.nextApprover.id, docType: "CLAIM", docId: args.claimId, stepOrder: args.stepOrder
          });
          emailActionLine = `EmailAction: ${buildEmailActionUrl(token)}\n`;
        } catch (e) {
          logger.warn("claim_email_action_token_failed", { claim_id: args.claimId, error: serializeError(e) });
        }
      }
      const body = [
        header(args.isReminder ? `CLEARANCE CLAIM — REMINDER` : `CLEARANCE CLAIM — ACTION REQUIRED`),
        ``,
        `Hello ${args.nextApprover.name || ""},`.trim(),
        ``,
        args.isReminder
          ? `This is a follow-up reminder — a clearance claim is still awaiting your ${roleLabel} action.`
          : `A clearance claim requires your ${roleLabel} action.`,
        ``,
        details,
        ``,
        emailActionLine,
        `Please log in to review and take action on this request.`,
        ``,
        footer()
      ].join("\n");

      await sendClaimMail(args.claimId, {
        to: [args.nextApprover.email],
        subject: `${args.isReminder ? "[Reminder]" : "[Action Required]"} ${claimTypeLabel} awaiting ${roleLabel} action`,
        text: body
      });

      sendTeamsCard({
        title: args.isReminder ? "Clearance Claim — Reminder" : "Clearance Claim — Action Required",
        summary: `Clearance claim from ${claimant} awaiting ${roleLabel} action`,
        subtitle: `Requires ${roleLabel} action`,
        color: "f59e0b",
        facts: [
          { name: "Claimant", value: claimant },
          { name: "Division", value: department || "—" },
          { name: "Amount", value: fmt(args.claimTotal, args.currency) },
          { name: "Status", value: statusLabel(args.status) }
        ]
      }).catch((e) => logger.warn("teams_claim_approver_failed", { error: serializeError(e) }));

      if (args.nextApprover.id) {
        void sendPushToUser(args.nextApprover.id, {
          title: args.isReminder ? "Clearance reminder" : "Clearance claim awaiting your approval",
          body: `${claimant} — ${fmt(args.claimTotal, args.currency)}`,
          data: { docType: "CLAIM", docId: args.claimId }
        });
      }
    } catch (error) {
      logger.warn("claim_approver_notification_failed", {
        claim_id: args.claimId, status: args.status, error: serializeError(error)
      });
    }
    return;
  }

  // ── Workflow-routed claims: the chain says who acts next ────────────────────
  // Never fall through to the legacy role lookup below for a claim on an
  // approval chain: it picks recipients by status alone, e.g. emailing the
  // requester's DIVISION EXCO on "MANAGER_APPROVED" - which sent Puleng
  // Masoabi Products & Services claims that Ketja Nhlapo owns. With no named
  // next approver, the current step is a group step (e.g. "Section: Human
  // Resources Operations"): tell its assigned person, or else its members.
  // Only the approver lookup is skipped - the claimant notices further down
  // (rejection, payback, refund...) still go out as before.
  const workflowRouted = await notifyWorkflowClaimGroupStep(args, details);

  // ── Notify approver (legacy role-based recipient lookup) ────────────────────
  let roles: Role[] = [];
  if (args.status === "SUBMITTED")              roles = ["MANAGER"];
  if (args.status === "MANAGER_APPROVED")       roles = ["EXCO"];
  if (args.status === "EXCO_APPROVED")          roles = ["ADMIN"];
  if (args.status === "HR_OFFICER")      roles = ["FINANCE"];
  if (args.status === "FINANCE_VERIFIED")       roles = ["FINANCE"];
  if (workflowRouted) roles = [];

  if (roles.length > 0) {
    try {
      const allRecipients = (
        await Promise.all(
          roles.map((role) =>
            role === "FINANCE"
              ? getFinanceRecipients()
              : args.status === "EXCO_APPROVED"
              ? getRecipients(role, null)
              : args.status === "SUBMITTED"
                ? getAssignedDepartmentOwnerRecipients(department, "manager_user_id")
                : args.status === "MANAGER_APPROVED"
                  ? getAssignedDepartmentOwnerRecipients(department, "exco_user_id")
                  : getRecipients(role, null)
          )
        )
      ).flat();

      const unique = Array.from(new Map(allRecipients.map((r) => [r.email, r])).values());
      const roleLabel = roles.map((r) => r.replace(/_/g, " ")).join(" / ");

      if (unique.length > 0) {
        const body = [
          header(`CLEARANCE CLAIM — ACTION REQUIRED`),
          ``,
          `Hello,`,
          ``,
          `A clearance claim requires your ${roleLabel} action.`,
          ``,
          details,
          ``,
          `Please log in to review and take action on this claim.`,
          ``,
          footer()
        ].join("\n");

        await sendClaimMail(args.claimId, {
          to: unique.map((r) => r.email),
          subject: `[Action Required] ${claimTypeLabel} awaiting ${roleLabel} action`,
          text: body
        });

        sendTeamsCard({
          title: "Clearance Claim — Action Required",
          summary: `Clearance claim from ${claimant} awaiting ${roleLabel} action`,
          subtitle: `Requires ${roleLabel} action`,
          color: "f59e0b",
          facts: [
            { name: "Claimant", value: claimant },
            { name: "Division", value: department || "—" },
            { name: "Amount", value: fmt(args.claimTotal, args.currency) },
            { name: "Status", value: statusLabel(args.status) }
          ]
        }).catch((e) => logger.warn("teams_claim_approver_failed", { error: serializeError(e) }));
      }
    } catch (error) {
      logger.warn("claim_approver_notification_failed", {
        claim_id: args.claimId, status: args.status, error: serializeError(error)
      });
    }
  }

  // ── Notify claimant of progress ───────────────────────────────────────────
  if (args.claimantEmail) {
    try {
      const claimantMessages: Record<string, string> = {
        SUBMITTED:              `Your clearance claim has been submitted and is awaiting manager approval.`,
        MANAGER_APPROVED:       `Your clearance claim has been approved by your manager and is now pending EXCO review.`,
        EXCO_APPROVED:          `Your clearance claim has been approved by EXCO and is now with HR for processing.`,
        HR_OFFICER:             `Your clearance claim is with Finance for verification.`,
        FINANCE_VERIFIED:       `Your clearance claim has been verified by Finance and is awaiting final settlement.`,
        CLOSED:                 `Your clearance claim has been fully approved and closed.`,
        // Trip-completion clearance outcomes (see claims.service.ts's
        // advanceClaimWorkflowStep) - the claim just finished its approval
        // chain and its financial outcome was determined.
        REFUND_DUE:              `Your trip expenses were more than your advance. A refund is due to you - it will be processed by Finance Treasury.`,
        PAYBACK_DUE:             `Your trip advance was more than your verified expenses. Please submit proof that you have paid back the outstanding amount.`,
        FINANCE_TREASURY_REVIEW: `Your trip is fully cleared and has been sent to Finance Treasury for final processing.`,
        PAYBACK_PROOF_SUBMITTED: `Your repayment proof has been submitted and is awaiting HR Operations verification.`,
        PAYBACK_PROOF_REJECTED:  `Your repayment proof was not accepted by HR Operations. Please review the reason and resubmit your proof.`,
        COMPLETED:               `Your trip clearance is complete - all processing has finished.`,
        CANCELLED:               `Your clearance claim has been cancelled.`
      };

      const statusMsg = claimantMessages[args.status];
      if (!statusMsg) return;

      const body = [
        header(`CLEARANCE CLAIM — STATUS UPDATE`),
        ``,
        `Hello ${claimant},`,
        ``,
        statusMsg,
        ``,
        details,
        ``,
        footer()
      ].join("\n");

      await sendClaimMail(args.claimId, {
        to: [args.claimantEmail],
        subject: `[Update] ${claimTypeLabel} — ${statusLabel(args.status)}`,
        text: body
      });

      sendTeamsCard({
        title: "Clearance Claim — Status Update",
        summary: `Clearance claim update for ${claimant}: ${statusLabel(args.status)}`,
        subtitle: `Update for ${claimant}`,
        color: "3b82f6",
        facts: [
          { name: "Claimant", value: claimant },
          { name: "Division", value: department || "—" },
          { name: "Amount", value: fmt(args.claimTotal, args.currency) },
          { name: "Status", value: statusLabel(args.status) }
        ]
      }).catch((e) => logger.warn("teams_claim_claimant_failed", { error: serializeError(e) }));
    } catch (error) {
      logger.warn("claim_claimant_notification_failed", {
        claim_id: args.claimId, status: args.status, error: serializeError(error)
      });
    }
  }
}

// Notifies every Finance Treasury recipient (getCompensationFinanceRecipients
// - same authority as Capture/Deductions/Refundable) that a clearance needs
// their attention: arrived from HR Operations, or was returned to HR and is
// back with them again.
export async function notifyTreasuryQueueItem(args: {
  claimId: string;
  claimantName: string | null;
  department: string | null;
  financialOutcome: string;
  amount: number;
  currency?: string | null;
}) {
  try {
    const recipients = await getCompensationFinanceRecipients();
    if (!recipients.length) return;
    const claimant = args.claimantName || "Claimant";
    const body = [
      header(`TRIP CLEARANCE — READY FOR TREASURY PROCESSING`),
      ``,
      `Hello,`,
      ``,
      `A trip clearance is ready for Finance Treasury processing.`,
      ``,
      detailBlock([
        ["Claimant", claimant],
        ["Division", args.department],
        ["Outcome", args.financialOutcome],
        ["Amount", fmt(args.amount, args.currency)]
      ]),
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: recipients.map((r) => r.email),
      subject: `[Action Required] Trip clearance ready for Treasury processing`,
      text: body
    });

    sendTeamsCard({
      title: "Trip Clearance — Treasury Processing",
      summary: `Trip clearance ready for Treasury processing: ${claimant}`,
      subtitle: args.financialOutcome,
      color: "0891b2",
      facts: [
        { name: "Claimant", value: claimant },
        { name: "Division", value: args.department || "—" },
        { name: "Outcome", value: args.financialOutcome },
        { name: "Amount", value: fmt(args.amount, args.currency) }
      ]
    }).catch((e) => logger.warn("teams_treasury_queue_failed", { error: serializeError(e) }));
  } catch (error) {
    logger.warn("treasury_queue_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

// Payback-proof rejection needs the specific reason in the email body, which
// notifyClaimTask's generic claimantMessages map can't carry - kept as its
// own small function rather than widening that map's shape for one case.
export async function notifyPaybackProofRejected(args: {
  claimId: string;
  claimantName: string | null;
  claimantEmail?: string | null;
  department: string | null;
  reason: string;
}) {
  if (!args.claimantEmail) return;
  const claimant = args.claimantName || "Claimant";
  try {
    const body = [
      header(`CLEARANCE CLAIM — PAYBACK PROOF REJECTED`),
      ``,
      `Hello ${claimant},`,
      ``,
      `Your repayment proof was not accepted by HR Operations. Please review the reason and resubmit your proof.`,
      ``,
      detailBlock([
        ["Claimant", claimant],
        ["Division", args.department],
        ["Reason", args.reason]
      ]),
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: [args.claimantEmail],
      subject: `[Action Required] Payback proof rejected — resubmission needed`,
      text: body
    });

    sendTeamsCard({
      title: "Clearance Claim — Payback Proof Rejected",
      summary: `Payback proof rejected for ${claimant}`,
      subtitle: args.reason,
      color: "dc2626",
      facts: [
        { name: "Claimant", value: claimant },
        { name: "Division", value: args.department || "—" },
        { name: "Reason", value: args.reason }
      ]
    }).catch((e) => logger.warn("teams_payback_proof_rejected_failed", { error: serializeError(e) }));
  } catch (error) {
    logger.warn("payback_proof_rejected_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

// Finance queried a payback proof from View Clearances (deductions.routes.ts):
// the employee must upload corrected proof; the HR Operations reviewer who
// owns the payback is copied for visibility (no action needed from them
// until the corrected proof arrives in their queue).
export async function notifyPaybackProofQueried(args: {
  claimId: string;
  claimantName: string | null;
  claimantEmail?: string | null;
  department: string | null;
  reason: string;
  amount: number;
  currency?: string | null;
  queriedByName: string | null;
  hrReviewer: { name: string | null; email: string | null } | null;
}) {
  const claimant = args.claimantName || "Claimant";
  const details = detailBlock([
    ["Claimant", claimant],
    ["Division", args.department],
    ["Payback amount", fmt(args.amount, args.currency)],
    ["Queried by", args.queriedByName ? `${args.queriedByName} (Finance)` : "Finance"],
    ["Query", args.reason]
  ]);
  try {
    if (args.claimantEmail) {
      await sendMail({
        to: [args.claimantEmail],
        subject: `[Action Required] Finance queried your payback proof — corrected proof needed`,
        text: [
          header(`CLEARANCE CLAIM — PAYBACK PROOF QUERIED`),
          ``,
          `Hello ${claimant},`,
          ``,
          `Finance has queried the repayment proof you submitted. Until corrected proof is submitted, the payback is treated as outstanding and may be deducted from your salary. Please open your clearance in FlowDesk and upload corrected proof.`,
          ``,
          details,
          ``,
          footer()
        ].join("\n")
      });
    }
    if (args.hrReviewer?.email) {
      await sendMail({
        to: [args.hrReviewer.email],
        subject: `[FYI] Finance queried a payback proof — ${claimant}`,
        text: [
          header(`CLEARANCE CLAIM — PAYBACK PROOF QUERIED BY FINANCE`),
          ``,
          `Hello ${args.hrReviewer.name || "HR Operations"},`,
          ``,
          `Finance has queried ${claimant}'s repayment proof and sent it back to them for correction. It will return to your HR Operations Review queue once they resubmit.`,
          ``,
          details,
          ``,
          footer()
        ].join("\n")
      });
    }

    sendTeamsCard({
      title: "Clearance Claim — Payback Proof Queried by Finance",
      summary: `Payback proof queried for ${claimant}`,
      subtitle: args.reason,
      color: "d97706",
      facts: [
        { name: "Claimant", value: claimant },
        { name: "Division", value: args.department || "—" },
        { name: "Amount", value: fmt(args.amount, args.currency) },
        { name: "Query", value: args.reason }
      ]
    }).catch((e) => logger.warn("teams_payback_proof_queried_failed", { error: serializeError(e) }));
  } catch (error) {
    logger.warn("payback_proof_queried_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

// ─── notifyUserOnboarded ──────────────────────────────────────────────────────

export async function notifyUserOnboarded(args: {
  userId: string;
  email: string;
  fullName: string | null;
  role: string;
  sectionOrDepartment: string | null;
  temporaryPassword: string;
}) {
  try {
    const name = args.fullName || args.email;
    const roleLabel = args.role.replace(/_/g, " ");
    const credentialLine = env.AD_AUTH_ENABLED
      ? `Use your Active Directory (network) credentials to sign in.\nIf local login is needed, your administrator has a temporary password for you.`
      : `Your temporary password is: ${args.temporaryPassword}\nPlease change it after your first sign-in.`;

    const message = buildOnboardingMessage({
      name,
      email: args.email,
      role: args.role,
      roleLabel,
      department: args.sectionOrDepartment,
      credentialLine
    });

    await sendMail({
      to: [args.email],
      subject: message.subject,
      text: message.body
    });

    sendTeamsCard(message.teams).catch((e) =>
      logger.warn("teams_onboarding_failed", { error: serializeError(e) })
    );
  } catch (error) {
    logger.warn("user_onboarding_notification_failed", {
      user_id: args.userId, email: args.email, error: serializeError(error)
    });
  }
}

// ─── notifyUserReactivated ────────────────────────────────────────────────────

export async function notifyUserReactivated(args: {
  userId: string;
  email: string;
  fullName: string | null;
  role: string;
  sectionOrDepartment: string | null;
}) {
  try {
    const name = args.fullName || args.email;
    const roleLabel = args.role.replace(/_/g, " ");

    const message = [
      header(`ACCOUNT REACTIVATED`),
      ``,
      `Hello ${name},`,
      ``,
      `Your account on the Advance Clearance System has been reactivated. You can now sign in again.`,
      ``,
      detailBlock([
        ["Email",      args.email],
        ["Role",       roleLabel],
        ["Division", args.sectionOrDepartment]
      ]),
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: [args.email],
      subject: `[Account Reactivated] Your access has been restored`,
      text: message
    });

    sendTeamsCard({
      title: "Account Reactivated",
      summary: `${name}'s account has been reactivated`,
      subtitle: roleLabel,
      color: "16a34a",
      facts: [
        { name: "Email", value: args.email },
        { name: "Role", value: roleLabel },
        { name: "Division", value: args.sectionOrDepartment || "—" }
      ]
    }).catch((e) => logger.warn("teams_reactivation_failed", { error: serializeError(e) }));
  } catch (error) {
    logger.warn("user_reactivation_notification_failed", {
      user_id: args.userId, email: args.email, error: serializeError(error)
    });
  }
}

// ─── notifyUserRoleChanged ────────────────────────────────────────────────────

export async function notifyUserRoleChanged(args: {
  userId: string;
  email: string;
  fullName: string | null;
  role: string;
  sectionOrDepartment: string | null;
}) {
  try {
    const name = args.fullName || args.email;
    const roleLabel = args.role.replace(/_/g, " ");

    const message = [
      header(`ROLE UPDATED`),
      ``,
      `Hello ${name},`,
      ``,
      `Your role on the Advance Clearance System has been updated. Your new role is shown below.`,
      ``,
      detailBlock([
        ["Email",      args.email],
        ["New Role",   roleLabel],
        ["Division", args.sectionOrDepartment]
      ]),
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: [args.email],
      subject: `[Role Updated] Your access on the Advance Clearance System has changed`,
      text: message
    });

    sendTeamsCard({
      title: "User Role Updated",
      summary: `${name}'s role has been changed to ${roleLabel}`,
      subtitle: roleLabel,
      color: "2563eb",
      facts: [
        { name: "Email", value: args.email },
        { name: "New Role", value: roleLabel },
        { name: "Division", value: args.sectionOrDepartment || "—" }
      ]
    }).catch((e) => logger.warn("teams_role_change_failed", { error: serializeError(e) }));
  } catch (error) {
    logger.warn("user_role_change_notification_failed", {
      user_id: args.userId, email: args.email, error: serializeError(error)
    });
  }
}

// ─── notifyProfileCompleted ───────────────────────────────────────────────────

export async function notifyProfileCompleted(args: {
  userId: string;
  fullName: string | null;
  email: string;
  department: string | null;
  employmentType: string;
  employeeNo: string | null;
}) {
  try {
    const name = args.fullName || args.email;

    // Notify the user confirming their profile is complete
    const userDetails = detailBlock([
      ["Name",            name],
      ["Division",      args.department],
      ["Employment Type", args.employmentType.replace(/_/g, " ")],
      ["Employee No.",    args.employeeNo]
    ]);

    const userBody = [
      header(`PROFILE COMPLETED SUCCESSFULLY`),
      ``,
      `Hello ${name},`,
      ``,
      `Your profile has been completed. You now have full access to the Advance Clearance System.`,
      ``,
      userDetails,
      ``,
      `You can now:`,
      `  • Submit advance requests`,
      `  • Track the status of your requests`,
      `  • View your request history`,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: [args.email],
      subject: `[Profile Complete] Welcome to the Advance Clearance System`,
      text: userBody
    });

    sendTeamsCard({
      title: "User Profile Completed",
      summary: `${name} has completed their profile and is now active`,
      subtitle: "Ready to submit advance requests",
      color: "16a34a",
      facts: [
        { name: "Name", value: name },
        { name: "Email", value: args.email },
        { name: "Division", value: args.department || "—" },
        { name: "Employment Type", value: args.employmentType.replace(/_/g, " ") },
        { name: "Employee No.", value: args.employeeNo || "—" }
      ]
    }).catch((e) => logger.warn("teams_profile_completed_failed", { error: serializeError(e) }));

    // Also notify administrators that a new user has completed onboarding.
    const hrRecipients = await getRecipients("ADMIN", null);
    if (hrRecipients.length > 0) {
      const hrDetails = detailBlock([
        ["Name",            name],
        ["Email",           args.email],
        ["Division",      args.department],
        ["Employment Type", args.employmentType.replace(/_/g, " ")],
        ["Employee No.",    args.employeeNo]
      ]);

      const hrBody = [
        header(`NEW USER PROFILE COMPLETED`),
        ``,
        `Hello,`,
        ``,
        `A user has completed their profile and is now active in the system.`,
        ``,
        hrDetails,
        ``,
        footer()
      ].join("\n");

      await sendMail({
        to: hrRecipients.map((r) => r.email),
        subject: `[New User] ${name} has completed their profile`,
        text: hrBody
      });
    }
  } catch (error) {
    logger.warn("profile_completed_notification_failed", {
      user_id: args.userId, error: serializeError(error)
    });
  }
}

// ─── Custom request types (e.g. Change Requests) ─────────────────────────────

export async function notifyCustomRequestStep(args: {
  submissionId: string;
  requestTypeName: string;
  requesterName: string | null;
  approverEmail: string | null;
  approverName: string | null;
  approverId?: string | null;
  stepLabel: string;
  // The chain step index approverId is being asked to act on — required to
  // mint a one-click email-approve/reject link bound to that exact step.
  stepOrder?: number;
}) {
  try {
    // FlowDesk Mobile: tapping it opens the request (app /custom-processes).
    if (args.approverId) {
      void sendPushToUser(args.approverId, {
        title: `${args.requestTypeName} awaiting your approval`,
        body: `${args.requesterName || "An employee"} · ${args.stepLabel}`,
        data: { docType: "CUSTOM_REQUEST", docId: args.submissionId }
      });
    }
    if (!args.approverEmail) return;

    let emailActionLine = "";
    if (args.approverId && args.stepOrder !== undefined) {
      try {
        const token = await createEmailActionToken({
          userId: args.approverId, docType: "CUSTOM_REQUEST", docId: args.submissionId, stepOrder: args.stepOrder
        });
        emailActionLine = `EmailAction: ${buildEmailActionUrl(token)}\n`;
      } catch (e) {
        logger.warn("custom_request_email_action_token_failed", { submission_id: args.submissionId, error: serializeError(e) });
      }
    }

    const body = [
      header(`${args.requestTypeName.toUpperCase()} — APPROVAL REQUIRED`),
      ``,
      `Hello ${args.approverName || ""},`,
      ``,
      `A ${args.requestTypeName.toLowerCase()} from ${args.requesterName || "an employee"} requires your approval (${args.stepLabel}).`,
      ``,
      emailActionLine,
      `Please log in to review this request.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: [args.approverEmail],
      subject: `[Action Required] ${args.requestTypeName} — ${args.stepLabel}`,
      text: body
    });
  } catch (error) {
    logger.warn("custom_request_notification_failed", {
      submission_id: args.submissionId, error: serializeError(error)
    });
  }
}

// Sent when a custom request's "user" field (e.g. Change Assignee) is filled
// in with a plain email address instead of a picked system user — i.e. the
// assignee doesn't have a FlowDesk account yet. Unlike notifyCustomRequestStep,
// there's no approverId/login link to mint, just a heads-up email.
export async function notifyCustomRequestUnregisteredAssignee(args: {
  submissionId: string;
  requestTypeName: string;
  requesterName: string | null;
  fieldLabel: string;
  assigneeEmail: string;
}) {
  try {
    const body = [
      header(`${args.requestTypeName.toUpperCase()} — YOU'VE BEEN ASSIGNED`),
      ``,
      `Hello,`,
      ``,
      `${args.requesterName || "An employee"} submitted a ${args.requestTypeName.toLowerCase()} and listed you as "${args.fieldLabel}".`,
      ``,
      `You don't appear to have a FlowDesk account yet — if you need to follow up on this request, contact ${args.requesterName || "the requester"} directly or ask IT/Admin to set up access.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: [args.assigneeEmail],
      subject: `[FYI] ${args.requestTypeName} — ${args.fieldLabel}`,
      text: body
    });
  } catch (error) {
    logger.warn("custom_request_unregistered_assignee_notification_failed", {
      submission_id: args.submissionId, error: serializeError(error)
    });
  }
}

// Sent to every current member of a Section picked in a custom request's
// "section" field (e.g. Change Implementor) — they're the ones expected to
// carry out the implementation, so they need to know even though, unlike
// "user_multi" assignees, nobody here needs to confirm anything.
export async function notifyCustomRequestSectionAssigned(args: {
  submissionId: string;
  requestTypeName: string;
  requesterName: string | null;
  fieldLabel: string;
  sectionName: string;
  memberEmails: string[];
}) {
  try {
    if (!args.memberEmails.length) return;

    const body = [
      header(`${args.requestTypeName.toUpperCase()} — YOUR DEPARTMENT IS THE IMPLEMENTOR`),
      ``,
      `Hello,`,
      ``,
      `${args.requesterName || "An employee"} submitted a ${args.requestTypeName.toLowerCase()} and listed your department, "${args.sectionName}", as the ${args.fieldLabel}.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: args.memberEmails,
      subject: `[FYI] ${args.requestTypeName} — ${args.fieldLabel} (${args.sectionName})`,
      text: body
    });
  } catch (error) {
    logger.warn("custom_request_section_assigned_notification_failed", {
      submission_id: args.submissionId, error: serializeError(error)
    });
  }
}

// Sent to a registered FlowDesk user named as a custom request's "user_multi"
// assignee (e.g. Change Assignee) — distinct from notifyCustomRequestUnregisteredAssignee,
// which only covers people invited by plain email with no account yet.
export async function notifyCustomRequestAssigneeAssigned(args: {
  submissionId: string;
  requestTypeName: string;
  requesterName: string | null;
  fieldLabel: string;
  assigneeEmail: string;
  assigneeName: string | null;
}) {
  try {
    const body = [
      header(`${args.requestTypeName.toUpperCase()} — YOU'VE BEEN ASSIGNED`),
      ``,
      `Hello ${args.assigneeName || ""},`,
      ``,
      `${args.requesterName || "An employee"} submitted a ${args.requestTypeName.toLowerCase()} and listed you as "${args.fieldLabel}".`,
      ``,
      `It's in your Approval Inbox in FlowDesk — confirm there once you're ready. It only goes to the approvers after every assignee has confirmed.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: [args.assigneeEmail],
      subject: `[Action Required] ${args.requestTypeName} — ${args.fieldLabel}`,
      text: body
    });
    // FlowDesk Mobile: they confirm from the app too.
    const assignee = (await query<{ id: string }>(`SELECT id FROM users WHERE lower(email) = lower($1) AND is_active LIMIT 1`, [args.assigneeEmail]))[0];
    if (assignee) {
      void sendPushToUser(assignee.id, {
        title: `${args.requestTypeName}: you're an assignee`,
        body: `${args.requesterName || "An employee"} listed you as "${args.fieldLabel}". Confirm when you're ready.`,
        data: { docType: "CUSTOM_REQUEST", docId: args.submissionId }
      });
    }
  } catch (error) {
    logger.warn("custom_request_assignee_assigned_notification_failed", {
      submission_id: args.submissionId, error: serializeError(error)
    });
  }
}

// Sent to every current member of a team named as a custom request's
// "user_multi" assignee (e.g. Change Assignee). Any one member can confirm
// readiness on the team's behalf, so everyone needs to know they were named.
export async function notifyCustomRequestTeamAssigned(args: {
  submissionId: string;
  requestTypeName: string;
  requesterName: string | null;
  fieldLabel: string;
  teamName: string;
  memberEmails: string[];
}) {
  try {
    if (!args.memberEmails.length) return;

    const body = [
      header(`${args.requestTypeName.toUpperCase()} — YOUR TEAM HAS BEEN ASSIGNED`),
      ``,
      `Hello,`,
      ``,
      `${args.requesterName || "An employee"} submitted a ${args.requestTypeName.toLowerCase()} and assigned it to "${args.teamName}" (${args.fieldLabel}), which you're part of.`,
      ``,
      `Only one of you needs to confirm - whoever confirms from their Approval Inbox in FlowDesk does it for everyone, and it drops off the others' inbox. It only goes to the approvers after that.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: args.memberEmails,
      subject: `[Action Required] ${args.requestTypeName} — ${args.fieldLabel} (${args.teamName})`,
      text: body
    });
  } catch (error) {
    logger.warn("custom_request_team_assigned_notification_failed", {
      submission_id: args.submissionId, error: serializeError(error)
    });
  }
}

// A nudge to an assignee (or group) who still hasn't confirmed - sent by the
// requester's Remind button or the SLA sweep instead of reminding the
// approver, who can't act until every assignee has confirmed.
export async function notifyCustomRequestAssigneeReminder(args: {
  submissionId: string;
  requestTypeName: string;
  requesterName: string | null;
  fieldLabel: string;
  assigneeLabel: string;
  // A section/department/division: any one member confirms for all of them.
  isGroup?: boolean;
  recipientEmails: string[];
  hoursPending: number;
}) {
  try {
    if (!args.recipientEmails.length) return;
    const days = Math.floor(args.hoursPending / 24);
    const body = [
      header(`${args.requestTypeName.toUpperCase()} — REMINDER: PLEASE CONFIRM`),
      ``,
      `Hello,`,
      ``,
      `${args.requesterName || "An employee"}'s ${args.requestTypeName.toLowerCase()} is waiting on you (${args.assigneeLabel}, ${args.fieldLabel})${days >= 1 ? ` - pending for ${days} day${days === 1 ? "" : "s"}` : ""}.`,
      ``,
      `Open it from your Approval Inbox in FlowDesk and confirm once you're ready.${args.isGroup ? ` Only one of you needs to - whoever confirms does it for the whole ${args.assigneeLabel.split(":")[0].toLowerCase()}.` : ""} It can't go to the approvers until every assignee has confirmed.`,
      ``,
      footer()
    ].join("\n");
    await sendMail({
      to: args.recipientEmails,
      subject: `[Reminder] ${args.requestTypeName} — ${args.fieldLabel}`,
      text: body
    });
  } catch (error) {
    logger.warn("custom_request_assignee_reminder_failed", { submission_id: args.submissionId, error: serializeError(error) });
  }
}

// Help & Support: a staff member wrote to the support team, or support
// replied. Same text whichever side it goes to; the chat itself is in the
// Approval Inbox (web) and Profile > Help & support (app).
// ─── notifyClearanceReminder ──────────────────────────────────────────────────
// The traveller: clear your advance by <date> (ai/clearance-reminders.ts).
// Tapping the push opens New Clearance on that advance (or the draft).

export async function notifyClearanceReminder(args: {
  userId: string;
  email: string | null;
  name: string | null;
  advanceId: string;
  reference: string;
  type: string;
  amount: number;
  currency: string;
  paidOn: string;
  dueOn: string;
  when: string;
  overdue: boolean;
  draftClearanceId: string | null;
}) {
  const who = args.name || "there";
  const what = `${args.type} advance ${args.reference} (${fmt(args.amount, args.currency)})`;
  const todo = args.draftClearanceId
    ? "You have started a clearance for it - please finish it, attach your receipts and submit it."
    : "Please submit your clearance: confirm what you actually spent on the trip and attach your receipts.";
  if (args.email) {
    const body = [
      header(args.overdue ? "ADVANCE CLEARANCE — OVERDUE" : "ADVANCE CLEARANCE — REMINDER"),
      ``,
      `Hello ${who},`,
      ``,
      args.overdue
        ? `The clearance for your ${what} was due on ${args.dueOn} and is now ${args.when.replace(/^overdue /, "")} overdue.`
        : `The clearance for your ${what} is ${args.when} (by ${args.dueOn}).`,
      todo,
      ``,
      detailBlock([
        ["Advance", args.reference],
        ["Type", args.type],
        ["Amount", fmt(args.amount, args.currency)],
        ["Paid", args.paidOn],
        ["Clearance due", args.dueOn]
      ]),
      ``,
      `Clear it in FlowDesk: Advances > Clearances (${env.APP_URL}), or in the FlowDesk mobile app. The AI Assistant can start the clearance for you.`,
      ``,
      footer()
    ].join("\n");
    await sendMail({
      to: [args.email],
      subject: args.overdue ? `[Overdue] Please clear your advance ${args.reference}` : `[Reminder] Clear your advance ${args.reference} by ${args.dueOn}`,
      text: body
    });
  }
  void sendPushToUser(args.userId, {
    title: args.overdue ? "Clearance overdue" : "Time to clear your advance",
    body: `${args.reference} - ${fmt(args.amount, args.currency)} - ${args.when}`,
    data: { url: args.draftClearanceId ? `/new-clearance?claim=${args.draftClearanceId}` : `/new-clearance?advance=${args.advanceId}` }
  });
}

export async function notifySupportMessage(args: { emails: string[]; subject: string; heading: string; lines: string[] }) {
  try {
    if (!args.emails.length) return;
    const body = [
      header(args.heading),
      ``,
      ...args.lines,
      ``,
      `Open it in FlowDesk > Approval Inbox, or in the app (Profile > Help & support).`,
      ``,
      footer()
    ].join("\n");
    await sendMail({ to: args.emails, subject: args.subject, text: body });
  } catch (error) {
    logger.warn("support_notification_failed", { error: serializeError(error) });
  }
}

// Maintenance Requests: every event (submitted, assigned, update requested,
// completed...) uses this one template - the module decides who hears about
// what (maintenance.service.ts notifyEvent). Photos stay in FlowDesk; the
// email only points at the request.
export async function notifyMaintenanceEvent(args: {
  requestNo: string;
  emails: string[];
  subject: string;
  heading: string;
  lines: string[];
}) {
  try {
    if (!args.emails.length) return;
    const body = [
      header(`MAINTENANCE ${args.requestNo} — ${args.heading.toUpperCase()}`),
      ``,
      ...args.lines,
      ``,
      `Open it in FlowDesk > Maintenance (or your Approval Inbox).`,
      ``,
      footer()
    ].join("\n");
    await sendMail({ to: args.emails, subject: `${args.subject} — ${args.requestNo}`, text: body });
  } catch (error) {
    logger.warn("maintenance_notification_failed", { request_no: args.requestNo, error: serializeError(error) });
  }
}

export async function notifyChangeRequestFollowUp(args: {
  submissionId: string;
  requestTypeName: string;
  requesterName: string | null;
  requesterEmail: string | null;
  implementationDate: string;
  closureNotes: string | null;
  approvers: Array<{ name: string | null; email: string | null }>;
}) {
  const requester = args.requesterName || "Requester";
  const details = detailBlock([
    ["Request Type",       args.requestTypeName],
    ["Requester",          requester],
    ["Implementation Date", args.implementationDate],
    ...(args.closureNotes ? [["Closure Notes", args.closureNotes] as [string, string]] : [])
  ]);

  const recipients = [
    ...(args.requesterEmail ? [args.requesterEmail] : []),
    ...args.approvers.map((a) => a.email).filter((e): e is string => !!e)
  ];
  const unique = [...new Set(recipients)];
  if (unique.length === 0) return;

  try {
    const body = [
      header(`${args.requestTypeName.toUpperCase()} — POST-IMPLEMENTATION REVIEW`),
      ``,
      `Hello,`,
      ``,
      `This is a follow-up notification for a ${args.requestTypeName.toLowerCase()} that was implemented on ${args.implementationDate}.`,
      ``,
      `Please confirm that the change has been implemented successfully and that no issues have arisen since implementation.`,
      ``,
      details,
      ``,
      `If you have concerns or encountered issues post-implementation, please log them immediately.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: unique,
      subject: `[Post-Implementation Review] ${args.requestTypeName} — ${args.implementationDate}`,
      text: body
    });

    sendTeamsCard({
      title: `${args.requestTypeName} — Post-Implementation Review`,
      summary: `Post-implementation review due for ${args.requestTypeName} by ${requester}`,
      subtitle: `Implemented on ${args.implementationDate}`,
      color: "0ea5e9",
      facts: [
        { name: "Requester", value: requester },
        { name: "Implementation Date", value: args.implementationDate },
        ...(args.closureNotes ? [{ name: "Closure Notes", value: args.closureNotes }] : [])
      ]
    }).catch((e) => logger.warn("teams_change_request_followup_failed", { error: serializeError(e) }));
  } catch (error) {
    logger.warn("change_request_followup_notification_failed", {
      submission_id: args.submissionId, error: serializeError(error)
    });
  }
}

export async function notifyCustomRequestDecision(args: {
  submissionId: string;
  requestTypeName: string;
  requesterEmail: string | null;
  requesterName: string | null;
  // RETURNED = rolled back for correction (Change Request): it's a draft again.
  decision: "APPROVED" | "REJECTED" | "RETURNED";
  decidedBy: string | null;
  comment?: string | null;
  // What happens next, for types with a stage after approval (e.g. a
  // Computer Request moving on to IT Provisioning).
  nextSteps?: string | null;
}) {
  try {
    if (!args.requesterEmail) return;

    const decisionText = args.decision === "RETURNED" ? "rolled back for correction" : args.decision.toLowerCase();
    const lines = [
      header(`${args.requestTypeName.toUpperCase()} — ${args.decision === "RETURNED" ? "ROLLED BACK FOR CORRECTION" : args.decision}`),
      ``,
      `Hello ${args.requesterName || ""},`,
      ``,
      `Your ${args.requestTypeName.toLowerCase()} has been ${decisionText} by ${args.decidedBy || "an approver"}.`
    ];
    if (args.comment) {
      lines.push(``, `Comment: ${args.comment}`);
    }
    if (args.nextSteps) {
      lines.push(``, args.nextSteps);
    }
    lines.push(``, footer());
    const body = lines.join("\n");

    await sendMail({
      to: [args.requesterEmail],
      subject: `[${args.decision === "RETURNED" ? "Rolled back for correction" : args.decision}] Your ${args.requestTypeName}`,
      text: body
    });
  } catch (error) {
    logger.warn("custom_request_notification_failed", {
      submission_id: args.submissionId, error: serializeError(error)
    });
  }
}

// Keeps the requester informed between submission and the final decision:
// on submit, and each time a step is signed and the request moves on.
export async function notifyCustomRequestProgress(args: {
  submissionId: string;
  requestTypeName: string;
  requesterEmail: string | null;
  requesterName: string | null;
  event: "SUBMITTED" | "STEP_APPROVED" | "ASSIGNEES_CONFIRMED";
  actedBy?: string | null;
  actedStepLabel?: string | null;
  comment?: string | null;
  nextApproverName: string | null;
  nextStepLabel: string;
  // Assignees still to confirm - the approver isn't asked until they have.
  waitingOnAssignees?: string[];
}) {
  try {
    if (!args.requesterEmail) return;
    const type = args.requestTypeName.toLowerCase();
    const approver = `${args.nextApproverName || "the next approver"} (${args.nextStepLabel})`;
    const waiting = args.waitingOnAssignees?.length
      ? `It is now waiting for the assignees to confirm they're ready: ${args.waitingOnAssignees.join(", ")}. Once they all have, it goes to ${approver}.`
      : `It is now waiting for ${approver}.`;
    const lines = [
      header(`${args.requestTypeName.toUpperCase()} — ${args.event === "SUBMITTED" ? "SUBMITTED" : "UPDATE"}`),
      ``,
      `Hello ${args.requesterName || ""},`,
      ``,
      args.event === "SUBMITTED"
        ? `Your ${type} has been submitted. ${waiting}`
        : args.event === "ASSIGNEES_CONFIRMED"
        ? `Every assignee on your ${type} has confirmed. ${waiting}`
        : `Your ${type} was approved by ${args.actedBy || "an approver"}${args.actedStepLabel ? ` (${args.actedStepLabel})` : ""}. ${waiting}`
    ];
    if (args.comment) lines.push(``, `Comment: ${args.comment}`);
    lines.push(``, footer());
    await sendMail({
      to: [args.requesterEmail],
      subject: args.event === "SUBMITTED"
        ? `[Submitted] Your ${args.requestTypeName}`
        : `[Update] Your ${args.requestTypeName} — with ${args.nextStepLabel}`,
      text: lines.join("\n")
    });
  } catch (error) {
    logger.warn("custom_request_progress_notification_failed", { submission_id: args.submissionId, error: serializeError(error) });
  }
}

// IT Provisioning stages the requester hears about after their Computer
// Request is approved. READY_FOR_COLLECTION and HANDED_OVER both ask them to
// confirm collection in FlowDesk - that confirmation is what closes the task.
export async function notifyItProvisioningRequester(args: {
  taskId: string;
  requesterEmail: string | null;
  requesterName: string | null;
  stage: "ASSIGNED" | "READY_FOR_COLLECTION" | "HANDED_OVER" | "COMPLETED";
  officerName?: string | null;
  assetNumber?: string | null;
  // Set for a follow-up reminder (1, 2, ...) about collecting/confirming.
  reminder?: number;
}) {
  try {
    if (!args.requesterEmail) return;
    const device = args.assetNumber ? ` (asset ${args.assetNumber})` : "";
    const confirm = `Once you have it, please open the request in FlowDesk (Custom Requests > My Requests) and click "I've collected my computer".`;
    const body: Record<typeof args.stage, { title: string; subject: string; text: string[] }> = {
      ASSIGNED: {
        title: "COMPUTER REQUEST — BEING PROVISIONED",
        subject: "[Update] Your computer is being prepared",
        text: [`${args.officerName || "An IT officer"} is now preparing your computer. We'll email you when it's ready to collect.`]
      },
      READY_FOR_COLLECTION: {
        title: "COMPUTER REQUEST — READY FOR COLLECTION",
        subject: "[Action Required] Your computer is ready for collection",
        text: [`Your computer${device} is ready. Please collect it from IT${args.officerName ? ` (${args.officerName})` : ""}.`, ``, confirm]
      },
      HANDED_OVER: {
        title: "COMPUTER REQUEST — PLEASE CONFIRM COLLECTION",
        subject: "[Action Required] Confirm you've collected your computer",
        text: [`IT has recorded handing over your computer${device}.`, ``, confirm]
      },
      COMPLETED: {
        title: "COMPUTER REQUEST — COMPLETED",
        subject: "[Completed] Your Computer Request",
        text: [`Thank you for confirming you've collected your computer${device}. Your request is now complete.`]
      }
    };
    const msg = body[args.stage];
    const reminderLine = args.reminder ? [`This is reminder ${args.reminder} - IT still has no confirmation that you've collected it.`, ``] : [];
    await sendMail({
      to: [args.requesterEmail],
      subject: args.reminder ? msg.subject.replace("[Action Required]", "[Reminder]") : msg.subject,
      text: [header(msg.title), ``, `Hello ${args.requesterName || ""},`, ``, ...reminderLine, ...msg.text, ``, footer()].join("\n")
    });
  } catch (error) {
    logger.warn("it_provisioning_requester_notification_failed", { task_id: args.taskId, error: serializeError(error) });
  }
}

// The IT officer on a Computer Request whose requester still hasn't
// confirmed collection after several reminders - follow up in person.
export async function notifyItCollectionUnconfirmed(args: {
  taskId: string; officerEmail: string | null; officerName: string | null; requesterName: string | null;
  assetNumber: string | null; since: string | null; reminders: number;
}) {
  try {
    if (!args.officerEmail) return;
    await sendMail({
      to: [args.officerEmail],
      subject: `[Follow up] ${args.requesterName || "A requester"} hasn't confirmed collecting their computer`,
      text: [header("COMPUTER REQUEST — COLLECTION NOT CONFIRMED"), ``, `Hello ${args.officerName || ""},`, ``,
        `${args.requesterName || "The requester"} still hasn't confirmed collecting their computer${args.assetNumber ? ` (asset ${args.assetNumber})` : ""}${args.since ? `, ready since ${new Date(args.since).toLocaleDateString("en-GB")}` : ""}, after ${args.reminders} reminders.`,
        ``, `Please follow up with them - or, if they have it, ask them to click "I've collected my computer" in FlowDesk (Custom Requests > My Requests).`,
        ``, footer()].join("\n")
    });
  } catch (error) {
    logger.warn("it_collection_unconfirmed_notification_failed", { task_id: args.taskId, error: serializeError(error) });
  }
}

// IT officers: a newly approved request in their queue (one assignee, or the
// whole default pool when it's first-to-claim), a request assigned to them by
// someone else, or the requester confirming collection.
export async function notifyItProvisioningOfficers(args: {
  taskId: string;
  recipients: Array<{ email: string | null; name: string | null }>;
  requesterName: string | null;
  event: "NEW_ASSIGNED" | "NEW_CLAIMABLE" | "ASSIGNED" | "COLLECTED";
}) {
  try {
    const to = args.recipients.map((r) => r.email).filter((e): e is string => Boolean(e));
    if (!to.length) return;
    const who = args.requesterName || "an employee";
    const text: Record<typeof args.event, { subject: string; line: string }> = {
      NEW_ASSIGNED: { subject: "[Action Required] Computer Request to provision", line: `A Computer Request from ${who} has been fully approved and assigned to you for provisioning.` },
      NEW_CLAIMABLE: { subject: "[Action Required] Computer Request waiting to be claimed", line: `A Computer Request from ${who} has been fully approved. Open IT Provisioning and claim it to start provisioning.` },
      ASSIGNED: { subject: "[Action Required] Computer Request assigned to you", line: `A Computer Request from ${who} has been assigned to you for provisioning.` },
      COLLECTED: { subject: "[Completed] Computer collected", line: `${who} has confirmed collecting their computer. The request is now complete.` }
    };
    const msg = text[args.event];
    await sendMail({
      to,
      subject: msg.subject,
      text: [header("IT PROVISIONING"), ``, msg.line, ``, footer()].join("\n")
    });
  } catch (error) {
    logger.warn("it_provisioning_officer_notification_failed", { task_id: args.taskId, error: serializeError(error) });
  }
}

// An approved BRS / Change Request that its requester chose to distribute.
export async function notifyDocumentDistributed(args: {
  docId: string;
  docLabel: string;
  title: string;
  distributedBy: string | null;
  message: string | null;
  where: string;
  recipientEmails: string[];
}) {
  try {
    if (!args.recipientEmails.length) return;
    const lines = [
      header(`${args.docLabel.toUpperCase()} — DISTRIBUTED TO YOU`),
      ``,
      `${args.distributedBy || "A colleague"} has shared an approved ${args.docLabel} with you:`,
      ``,
      `  ${args.title}`
    ];
    if (args.message) lines.push(``, `Message: ${args.message}`);
    lines.push(``, `View it and download the PDF in FlowDesk: ${args.where}.`, ``, footer());
    await sendMail({
      to: args.recipientEmails,
      subject: `[For your information] ${args.docLabel}: ${args.title}`.slice(0, 200),
      text: lines.join("\n")
    });
  } catch (error) {
    logger.warn("document_distribution_notification_failed", { doc_id: args.docId, error: serializeError(error) });
  }
}

export async function notifyCustomRequestCancelled(args: {
  submissionId: string;
  requestTypeName: string;
  requesterName: string | null;
  approverEmail: string | null;
  approverName: string | null;
  comment: string;
}) {
  try {
    if (!args.approverEmail) return;

    const lines = [
      header(`${args.requestTypeName.toUpperCase()} — WITHDRAWN`),
      ``,
      `Hello ${args.approverName || ""},`,
      ``,
      `${args.requesterName || "The requester"} has withdrawn their ${args.requestTypeName.toLowerCase()} that was awaiting your approval. No further action is needed.`,
      ``,
      `Comment: ${args.comment}`,
      ``,
      footer()
    ];

    await sendMail({
      to: [args.approverEmail],
      subject: `[Withdrawn] ${args.requestTypeName}`,
      text: lines.join("\n")
    });
  } catch (error) {
    logger.warn("custom_request_cancel_notification_failed", {
      submission_id: args.submissionId, error: serializeError(error)
    });
  }
}

// ─── BRS notifications ─────────────────────────────────────────────────────────

// Someone made owner (full rights) or co-writer (can edit content) of a BRS.
export async function notifyBrsPeopleAdded(args: {
  documentId: string;
  brsTitle: string;
  addedBy: string | null;
  owners: Array<{ email: string; full_name: string | null }>;
  coWriters: Array<{ email: string; full_name: string | null }>;
}) {
  try {
    const who = args.addedBy || "A colleague";
    for (const owner of args.owners) {
      if (!owner.email) continue;
      await sendMail({
        to: [owner.email],
        subject: `[BRS] You are an owner of "${args.brsTitle}"`,
        text: [header("BRS — YOU ARE AN OWNER"), ``, `Hello ${owner.full_name || ""},`, ``,
          `${who} made you an owner of the BRS "${args.brsTitle}". As an owner you have full rights: edit every section, send it on, route it for approval, distribute and amend it.`,
          ``, `Open it in FlowDesk: BRS Studio > My BRS.`, ``, footer()].join("\n")
      });
    }
    const to = args.coWriters.map((c) => c.email).filter(Boolean);
    if (to.length) {
      await sendMail({
        to,
        subject: `[BRS] You are a co-writer on "${args.brsTitle}"`,
        text: [header("BRS — YOU ARE A CO-WRITER"), ``, `Hello,`, ``,
          `${who} added you as a co-writer on the BRS "${args.brsTitle}". You can edit its sections and Intake; every change you save is kept in its history.`,
          ``, `Open it in FlowDesk: BRS Studio > My BRS.`, ``, footer()].join("\n")
      });
    }
  } catch (error) {
    logger.warn("brs_people_added_notification_failed", { document_id: args.documentId, error: serializeError(error) });
  }
}

// Someone who already approved a Change Request / BRS: it was edited after
// they approved (lib/approvalChanges.ts).
export async function notifyApprovedItemChanged(args: {
  docId: string; itemLabel: string; title: string; approverEmail: string | null; approverName: string | null;
  changedBy: string | null; summary: string;
}) {
  try {
    if (!args.approverEmail) return;
    await sendMail({
      to: [args.approverEmail],
      subject: `[Changed after your approval] ${args.itemLabel}: ${args.title}`,
      text: [header(`${args.itemLabel.toUpperCase()} — CHANGED AFTER YOU APPROVED`), ``, `Hello ${args.approverName || ""},`, ``,
        `You approved the ${args.itemLabel} "${args.title}". ${args.changedBy || "Someone"} has changed it since:`, ``,
        `  ${args.summary}`, ``,
        `Open it in FlowDesk to review - its History shows exactly what changed, before and after. If the change affects your approval, raise it with the requester or comment on it.`,
        ``, footer()].join("\n")
    });
  } catch (error) {
    logger.warn("approved_item_changed_notification_failed", { doc_id: args.docId, error: serializeError(error) });
  }
}

// Owners and co-writers added to a Change Request (see change-collab.routes.ts).
export async function notifyChangeRequestPeopleAdded(args: {
  submissionId: string;
  title: string;
  addedBy: string | null;
  owners: Array<{ email: string; full_name: string | null }>;
  coWriterEmails: string[];
}) {
  try {
    const who = args.addedBy || "A colleague";
    for (const owner of args.owners) {
      if (!owner.email) continue;
      await sendMail({
        to: [owner.email],
        subject: `[Change Request] You are a co-owner of "${args.title}"`,
        text: [header("CHANGE REQUEST — YOU ARE A CO-OWNER"), ``, `Hello ${owner.full_name || ""},`, ``,
          `${who} made you a co-owner of the Change Request "${args.title}". As a co-owner you have the same rights as the requester: edit it, add or remove people and sections, submit it, send reminders, cancel or close it, and distribute it. You will also get its approval updates.`,
          ``, `Open it in FlowDesk: Custom Processes > Change Request > My Requests.`, ``, footer()].join("\n")
      });
    }
    if (args.coWriterEmails.length) {
      await sendMail({
        to: args.coWriterEmails,
        subject: `[Change Request] You were added to "${args.title}"`,
        text: [header("CHANGE REQUEST — YOU WERE ADDED"), ``, `Hello,`, ``,
          `${who} added you to the Change Request "${args.title}". You can open it, comment on it and, if you were given edit rights, work on it; every change is kept in its history.`,
          ``, `Open it in FlowDesk: Custom Processes > Change Request > My Requests.`, ``, footer()].join("\n")
      });
    }
  } catch (error) {
    logger.warn("change_request_people_added_notification_failed", { submission_id: args.submissionId, error: serializeError(error) });
  }
}

// Reviewers of a BRS - comment only, no approval.
export async function notifyBrsReviewersAdded(args: { documentId: string; brsTitle: string; addedBy: string | null; emails: string[] }) {
  try {
    if (!args.emails.length) return;
    await sendMail({
      to: args.emails,
      subject: `[Review requested] BRS: ${args.brsTitle}`,
      text: [header("BRS — YOUR REVIEW IS REQUESTED"), ``, `Hello,`, ``,
        `${args.addedBy || "A colleague"} asked you to review the BRS "${args.brsTitle}". Please read it and add your comments — you don't need to approve it.`,
        ``, `Open it in FlowDesk: BRS Studio > Assigned to Me.`, ``, footer()].join("\n")
    });
  } catch (error) {
    logger.warn("brs_reviewers_notification_failed", { document_id: args.documentId, error: serializeError(error) });
  }
}

export async function notifyBrsSectionAssigned(args: {
  documentId: string;
  brsTitle: string;
  requesterName: string | null;
  sectionTitle: string;
  assigneeEmails: string[];
}) {
  try {
    if (!args.assigneeEmails.length) return;

    const body = [
      header("BRS — SECTION ASSIGNED TO YOU"),
      ``,
      `Hello,`,
      ``,
      args.sectionTitle.includes(", ")
        ? `${args.requesterName || "A colleague"} invited you to collaborate on these sections of the BRS "${args.brsTitle}": ${args.sectionTitle}. Please fill them in and confirm each when it's ready.`
        : `${args.requesterName || "A colleague"} assigned you the "${args.sectionTitle}" section of the BRS "${args.brsTitle}" — please fill it in and confirm when it's ready.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: args.assigneeEmails,
      subject: `[Action Required] BRS — ${args.sectionTitle} (${args.brsTitle})`,
      text: body
    });
  } catch (error) {
    logger.warn("brs_section_assigned_notification_failed", { document_id: args.documentId, error: serializeError(error) });
  }
}

export async function notifyBrsReturnedToDraft(args: {
  documentId: string;
  brsTitle: string;
  requesterEmail: string | null;
  requesterName: string | null;
  returnedBy: string | null;
  comment: string | null;
}) {
  try {
    if (!args.requesterEmail) return;

    const lines = [
      header("BRS — RETURNED FOR REWORK"),
      ``,
      `Hello ${args.requesterName || ""},`,
      ``,
      `Your BRS "${args.brsTitle}" was not approved and has been returned to Draft by ${args.returnedBy || "an approver"}. Nothing has been cleared — update what's needed and route it for approval again when ready.`
    ];
    if (args.comment) lines.push(``, `Comment: ${args.comment}`);
    lines.push(``, footer());

    await sendMail({
      to: [args.requesterEmail],
      subject: `[Returned] BRS — ${args.brsTitle}`,
      text: lines.join("\n")
    });
  } catch (error) {
    logger.warn("brs_returned_to_draft_notification_failed", { document_id: args.documentId, error: serializeError(error) });
  }
}

// ─── Delegation notifications ─────────────────────────────────────────────────

export async function notifyDelegationAssigned(args: {
  delegationId: string;
  managerName: string | null;
  managerEmail: string | null;
  delegateName: string | null;
  delegateEmail: string | null;
  department: string | null;
  fromDate: string | null;
  toDate: string | null;
}) {
  const period = args.fromDate && args.toDate
    ? `${args.fromDate} to ${args.toDate}`
    : args.fromDate ? `from ${args.fromDate}` : args.toDate ? `until ${args.toDate}` : "until further notice";

  // Notify the delegate
  if (args.delegateEmail) {
    try {
      const body = [
        header("DELEGATION ASSIGNED"),
        ``,
        `Hello ${args.delegateName || ""},`,
        ``,
        `${args.managerName || "A manager"} has delegated their approval authority to you.`,
        ``,
        detailBlock([
          ["Delegating Manager", args.managerName],
          ["Division",         args.department],
          ["Period",             period]
        ]),
        ``,
        `You will receive approval requests on their behalf during this period. Please log in to review any pending items.`,
        ``,
        footer()
      ].join("\n");

      await sendMail({
        to: [args.delegateEmail],
        subject: `[Delegation] You have been assigned as delegate for ${args.managerName || "a manager"}`,
        text: body
      });

      sendTeamsCard({
        title: "Delegation Assigned",
        summary: `${args.managerName} has delegated approval authority to ${args.delegateName}`,
        color: "7c3aed",
        facts: [
          { name: "Manager",    value: args.managerName || "—" },
          { name: "Division", value: args.department  || "—" },
          { name: "Period",     value: period }
        ]
      }).catch((e) => logger.warn("teams_delegation_assigned_failed", { error: serializeError(e) }));
    } catch (error) {
      logger.warn("delegation_assigned_delegate_notification_failed", {
        delegation_id: args.delegationId, error: serializeError(error)
      });
    }
  }

  // Confirm to the manager
  if (args.managerEmail) {
    try {
      const body = [
        header("DELEGATION CONFIRMED"),
        ``,
        `Hello ${args.managerName || ""},`,
        ``,
        `Your approval authority has been successfully delegated.`,
        ``,
        detailBlock([
          ["Delegate",   args.delegateName],
          ["Division", args.department],
          ["Period",     period]
        ]),
        ``,
        `${args.delegateName || "Your delegate"} will handle approvals on your behalf during this period.`,
        ``,
        footer()
      ].join("\n");

      await sendMail({
        to: [args.managerEmail],
        subject: `[Delegation] Your approvals delegated to ${args.delegateName || "delegate"}`,
        text: body
      });
    } catch (error) {
      logger.warn("delegation_assigned_manager_notification_failed", {
        delegation_id: args.delegationId, error: serializeError(error)
      });
    }
  }
}

export async function notifyPositionAssigned(args: {
  assigneeName: string | null;
  assigneeEmail: string | null;
  positionLabel: string; // e.g. "HOD", "Manager", "Exco Member"
  groupLabel: string;    // department or section name
  groupType: "Division" | "Department";
}) {
  if (!args.assigneeEmail) return;
  try {
    const body = [
      header("POSITION ASSIGNED"),
      ``,
      `Hello ${args.assigneeName || ""},`,
      ``,
      `You have been assigned as ${args.positionLabel} of the ${args.groupLabel} ${args.groupType.toLowerCase()}.`,
      ``,
      detailBlock([
        ["Position",      args.positionLabel],
        [args.groupType,  args.groupLabel]
      ]),
      ``,
      `Please log in to review your new responsibilities, including any pending approvals routed to this position.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({
      to: [args.assigneeEmail],
      subject: `[Invitation] You have been assigned as ${args.positionLabel} of ${args.groupLabel}`,
      text: body
    });

    sendTeamsCard({
      title: "Position Assigned",
      summary: `${args.assigneeName || "A user"} has been assigned as ${args.positionLabel} of ${args.groupLabel}`,
      color: "0ea5e9",
      facts: [
        { name: "Assignee",     value: args.assigneeName || "—" },
        { name: "Position",     value: args.positionLabel },
        { name: args.groupType, value: args.groupLabel }
      ]
    }).catch((e) => logger.warn("teams_position_assigned_failed", { error: serializeError(e) }));
  } catch (error) {
    logger.warn("position_assigned_notification_failed", { error: serializeError(error) });
  }
}

export async function notifyAdvanceReminder(args: {
  advanceId: string;
  advanceType: string;
  requesterName: string | null;
  department: string | null;
  requestedTotal: number;
  currency?: string | null;
  status: string;
  approverName: string | null;
  approverEmail: string | null;
  approverTitle: string | null;
  senderName: string | null;
  senderEmail: string | null;
}) {
  const details = detailBlock([
    ["Requester",  args.requesterName],
    ["Division", args.department],
    ["Type",       args.advanceType.replace(/_/g, " ")],
    ["Amount",     fmt(args.requestedTotal, args.currency)],
    ["Status",     statusLabel(args.status)]
  ]);

  // Email the approver
  if (args.approverEmail) {
    try {
      const roleLabel = args.approverTitle || "Approver";
      const body = [
        header("ADVANCE REQUEST — REMINDER"),
        ``,
        `Hello ${args.approverName || ""},`,
        ``,
        `This is a friendly reminder that an advance request is awaiting your ${roleLabel} approval.`,
        ``,
        details,
        ``,
        `Please log in to review and take action on this request.`,
        ``,
        footer()
      ].join("\n");

      await sendMail({
        to: [args.approverEmail],
        subject: `[Reminder] ${advanceTypeLabel(args.advanceType)} awaiting ${roleLabel} approval`,
        text: body
      });

      sendTeamsCard({
        title: "Advance Request Reminder",
        summary: `${args.senderName || "Requester"} sent a reminder to ${args.approverName || args.approverEmail}`,
        color: "f59e0b",
        facts: [
          { name: "Requester",  value: args.requesterName || "—" },
          { name: "Division", value: args.department    || "—" },
          { name: "Amount",     value: fmt(args.requestedTotal, args.currency) },
          { name: "Sent to",    value: args.approverName  || "—" }
        ]
      }).catch((e) => logger.warn("teams_advance_reminder_failed", { error: serializeError(e) }));
    } catch (error) {
      logger.warn("advance_reminder_approver_notification_failed", {
        advance_id: args.advanceId, error: serializeError(error)
      });
    }
  }

  // Confirm to the sender
  if (args.senderEmail) {
    try {
      const body = [
        header("REMINDER SENT"),
        ``,
        `Hello ${args.senderName || ""},`,
        ``,
        `Your reminder has been sent to ${args.approverName || "the approver"} for the advance request below.`,
        ``,
        details,
        ``,
        footer()
      ].join("\n");

      await sendMail({
        to: [args.senderEmail],
        subject: `[Reminder Sent] ${advanceTypeLabel(args.advanceType)} — reminder sent to ${args.approverName || "approver"}`,
        text: body
      });
    } catch (error) {
      logger.warn("advance_reminder_sender_notification_failed", {
        advance_id: args.advanceId, error: serializeError(error)
      });
    }
  }
}

export async function notifyDelegationEnded(args: {
  delegationId: string;
  managerName: string | null;
  managerEmail: string | null;
  delegateName: string | null;
  delegateEmail: string | null;
  department: string | null;
  endedBy: string | null;
}) {
  // Notify the delegate
  if (args.delegateEmail) {
    try {
      const body = [
        header("DELEGATION ENDED"),
        ``,
        `Hello ${args.delegateName || ""},`,
        ``,
        `Your delegation from ${args.managerName || "your manager"} has been ended by ${args.endedBy || "an administrator"}.`,
        ``,
        detailBlock([
          ["Manager",    args.managerName],
          ["Division", args.department]
        ]),
        ``,
        `You will no longer receive approval requests on their behalf.`,
        ``,
        footer()
      ].join("\n");

      await sendMail({
        to: [args.delegateEmail],
        subject: `[Delegation Ended] Your delegation from ${args.managerName || "manager"} has ended`,
        text: body
      });

      sendTeamsCard({
        title: "Delegation Ended",
        summary: `Delegation from ${args.managerName} to ${args.delegateName} has ended`,
        color: "6b7280",
        facts: [
          { name: "Manager",    value: args.managerName  || "—" },
          { name: "Delegate",   value: args.delegateName || "—" },
          { name: "Division", value: args.department   || "—" },
          { name: "Ended by",   value: args.endedBy      || "—" }
        ]
      }).catch((e) => logger.warn("teams_delegation_ended_failed", { error: serializeError(e) }));
    } catch (error) {
      logger.warn("delegation_ended_delegate_notification_failed", {
        delegation_id: args.delegationId, error: serializeError(error)
      });
    }
  }

  // Confirm to the manager
  if (args.managerEmail) {
    try {
      const body = [
        header("DELEGATION ENDED"),
        ``,
        `Hello ${args.managerName || ""},`,
        ``,
        `The delegation to ${args.delegateName || "your delegate"} for ${args.department || "your department"} has been ended by ${args.endedBy || "an administrator"}.`,
        ``,
        `You will now receive approval requests directly again.`,
        ``,
        footer()
      ].join("\n");

      await sendMail({
        to: [args.managerEmail],
        subject: `[Delegation Ended] Delegation to ${args.delegateName || "delegate"} has ended`,
        text: body
      });
    } catch (error) {
      logger.warn("delegation_ended_manager_notification_failed", {
        delegation_id: args.delegationId, error: serializeError(error)
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Standby Roster & Claim Management
// ---------------------------------------------------------------------------

export async function notifyStandbyRosterPublished(args: {
  rosterId: string;
  teamName: string | null;
  month: string;
  recipients: { name: string | null; email: string }[];
}) {
  if (!args.recipients.length) return;
  try {
    const body = [
      header("STANDBY ROSTER PUBLISHED"),
      ``,
      `Your standby roster for ${args.month} has been published.`,
      ``,
      detailBlock([["Section", args.teamName], ["Month", args.month]]),
      ``,
      `Log in to FlowDesk to view your standby schedule.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: args.recipients.map((r) => r.email), subject: `[Standby] Your standby roster for ${args.month} has been published`, text: body });
    sendTeamsCard({
      title: "Standby Roster Published",
      summary: `${args.teamName || "Section"} standby roster for ${args.month} is now published`,
      color: "22c55e",
      facts: [["Section", args.teamName || "—"], ["Month", args.month]].map(([name, value]) => ({ name, value }))
    }).catch((e) => logger.warn("teams_standby_roster_published_failed", { error: serializeError(e) }));
  } catch (error) {
    logger.warn("standby_roster_published_notification_failed", { roster_id: args.rosterId, error: serializeError(error) });
  }
}

export async function notifyStandbyClaimSubmitted(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  approverName: string | null;
  approverEmail: string | null;
  title: string;
  approverId?: string | null;
  stepOrder?: number;
  routeVersion?: number;
}) {
  if (!args.approverEmail) return;
  try {
    let emailActionLine = "";
    if (args.approverId && args.stepOrder !== undefined) {
      try {
        const token = await createEmailActionToken({
          userId: args.approverId, docType: "STANDBY_CLAIM", docId: args.claimId, stepOrder: args.stepOrder, routeVersion: args.routeVersion
        });
        emailActionLine = `EmailAction: ${buildEmailActionUrl(token)}\n`;
      } catch (e) {
        logger.warn("standby_claim_email_action_token_failed", { claim_id: args.claimId, error: serializeError(e) });
      }
    }
    const body = [
      header("STANDBY CLAIM — REVIEW REQUIRED"),
      ``,
      `Hello ${args.approverName || ""},`,
      ``,
      `A standby claim requires your review as ${args.title}.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Employee", args.employeeName]]),
      ``,
      emailActionLine,
      `Please log in to review this claim.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.approverEmail], subject: `[Review Required] Standby claim ${args.claimNo} from ${args.employeeName || "an employee"}`, text: body });
  } catch (error) {
    logger.warn("standby_claim_submitted_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyStandbyClaimReturned(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  employeeEmail: string | null;
  reason: string;
  action: "REJECTED" | "RETURNED";
}) {
  if (!args.employeeEmail) return;
  const label = args.action === "REJECTED" ? "rejected" : "sent back for correction";
  try {
    const body = [
      header(`STANDBY CLAIM ${args.action}`),
      ``,
      `Hello ${args.employeeName || ""},`,
      ``,
      `Your standby claim ${args.claimNo} has been ${label}.`,
      ``,
      detailBlock([["Reason", args.reason]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.employeeEmail], subject: `[Standby] Your claim ${args.claimNo} was ${label}`, text: body });
  } catch (error) {
    logger.warn("standby_claim_returned_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyStandbyClaimFinanceReady(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
}) {
  try {
    const recipients = await getCompensationFinanceRecipients();
    if (!recipients.length) return;
    const body = [
      header("STANDBY CLAIM AWAITING TREASURY"),
      ``,
      `A standby claim has been fully approved and is now awaiting Treasury.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Employee", args.employeeName]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: recipients.map((r) => r.email), subject: `[Treasury] Standby claim ${args.claimNo} awaiting Treasury`, text: body });
  } catch (error) {
    logger.warn("standby_claim_finance_ready_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyStandbyClaimProcessed(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  employeeEmail: string | null;
  amount: number;
}) {
  if (!args.employeeEmail) return;
  try {
    const body = [
      header("STANDBY CLAIM PROCESSED"),
      ``,
      `Hello ${args.employeeName || ""},`,
      ``,
      `Your standby claim has been processed by Finance and sent for payment.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Amount", fmt(args.amount, "LSL")]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.employeeEmail], subject: `[Standby] Claim ${args.claimNo} processed and sent for payment`, text: body });
  } catch (error) {
    logger.warn("standby_claim_processed_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyStandbyClaimPaid(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  employeeEmail: string | null;
  amount: number;
}) {
  if (!args.employeeEmail) return;
  try {
    const body = [
      header("STANDBY CLAIM PAID"),
      ``,
      `Hello ${args.employeeName || ""},`,
      ``,
      `Your standby claim payment has been completed.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Amount", fmt(args.amount, "LSL")]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.employeeEmail], subject: `[Standby] Claim ${args.claimNo} has been paid`, text: body });
  } catch (error) {
    logger.warn("standby_claim_paid_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

// No more Finance stage — a claim is done the moment its approval chain
// finishes. Compensable Hours is already known at that point (computed at
// claim generation, never touched by Finance), so this fires straight off
// the final approval instead of waiting on a payment step.
export async function notifyStandbyClaimClosed(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  employeeEmail: string | null;
  compensableHours: number;
}) {
  if (!args.employeeEmail) return;
  try {
    const body = [
      header("STANDBY CLAIM CLOSED"),
      ``,
      `Hello ${args.employeeName || ""},`,
      ``,
      `Your standby claim has been fully approved and is now closed.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Compensable Hours", args.compensableHours.toFixed(2)]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.employeeEmail], subject: `[Standby] Claim ${args.claimNo} closed — ${args.compensableHours.toFixed(2)} compensable hours`, text: body });
  } catch (error) {
    logger.warn("standby_claim_closed_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

// Call-Out — a separate, event-based claim type from the monthly Standby
// Claim above (time worked inside an active standby window, rather than a
// month's whole standby duty). Deliberately not wired into the
// email-action-token system (createEmailActionToken's docType lookup would
// need a new "STANDBY_CALLOUT" branch it doesn't have) — plain notification
// only, no inline approve/reject link.
export async function notifyStandbyCalloutReadyForTreasury(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
}) {
  try {
    const recipients = await getCompensationFinanceRecipients();
    if (!recipients.length) return;
    const body = [
      header("CALL-OUT AWAITING TREASURY"),
      ``,
      `A call-out claim has been fully approved and is now awaiting Treasury.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Employee", args.employeeName]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: recipients.map((r) => r.email), subject: `[Treasury] Call-out ${args.claimNo} awaiting Treasury`, text: body });
  } catch (error) {
    logger.warn("standby_callout_ready_for_treasury_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyStandbyCalloutSubmitted(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  approverName: string | null;
  approverEmail: string | null;
  title: string;
}) {
  if (!args.approverEmail) return;
  try {
    const body = [
      header("CALL-OUT — REVIEW REQUIRED"),
      ``,
      `Hello ${args.approverName || ""},`,
      ``,
      `A call-out claim needs your review as ${args.title}.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Employee", args.employeeName]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.approverEmail], subject: `[Standby] Call-out ${args.claimNo} awaiting your review`, text: body });
  } catch (error) {
    logger.warn("standby_callout_submitted_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyStandbyCalloutReturned(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  employeeEmail: string | null;
  reason: string;
  action: "REJECTED" | "RETURNED";
}) {
  if (!args.employeeEmail) return;
  const label = args.action === "REJECTED" ? "rejected" : "sent back for correction";
  try {
    const body = [
      header(`CALL-OUT ${args.action}`),
      ``,
      `Hello ${args.employeeName || ""},`,
      ``,
      `Your call-out claim ${args.claimNo} has been ${label}.`,
      ``,
      detailBlock([["Reason", args.reason]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.employeeEmail], subject: `[Standby] Your call-out ${args.claimNo} was ${label}`, text: body });
  } catch (error) {
    logger.warn("standby_callout_returned_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyStandbyCalloutClosed(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  employeeEmail: string | null;
  convertedHours: number;
}) {
  if (!args.employeeEmail) return;
  try {
    const body = [
      header("CALL-OUT CLOSED"),
      ``,
      `Hello ${args.employeeName || ""},`,
      ``,
      `Your call-out claim has been fully approved and is now closed.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Converted Hours", args.convertedHours.toFixed(2)]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.employeeEmail], subject: `[Standby] Call-out ${args.claimNo} closed — ${args.convertedHours.toFixed(2)} converted hours`, text: body });
  } catch (error) {
    logger.warn("standby_callout_closed_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

// ─── Overtime request/claim — mirrors the Standby notification set above ────

export async function notifyOvertimeRequestSubmitted(args: {
  requestId: string;
  requestNo: string;
  employeeName: string | null;
  approverName: string | null;
  approverEmail: string | null;
  title: string;
  // The approver's user id + the workflow step (and route_version, since a
  // send-back bumps this) they're being asked to act on - required to mint a
  // one-click email-approve/reject link bound to that exact step.
  approverId?: string | null;
  stepOrder?: number;
  routeVersion?: number;
}) {
  if (!args.approverEmail) return;
  try {
    let emailActionLine = "";
    if (args.approverId && args.stepOrder !== undefined) {
      try {
        const token = await createEmailActionToken({
          userId: args.approverId, docType: "OVERTIME_REQUEST", docId: args.requestId, stepOrder: args.stepOrder, routeVersion: args.routeVersion
        });
        emailActionLine = `EmailAction: ${buildEmailActionUrl(token)}\n`;
      } catch (e) {
        logger.warn("overtime_request_email_action_token_failed", { request_id: args.requestId, error: serializeError(e) });
      }
    }
    const body = [
      header("OVERTIME REQUEST — REVIEW REQUIRED"),
      ``,
      `Hello ${args.approverName || ""},`,
      ``,
      `An overtime request requires your review as ${args.title}.`,
      ``,
      detailBlock([["Request No.", args.requestNo], ["Employee", args.employeeName]]),
      ``,
      emailActionLine,
      `Please log in to review this request.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.approverEmail], subject: `[Review Required] Overtime request ${args.requestNo} from ${args.employeeName || "an employee"}`, text: body });
  } catch (error) {
    logger.warn("overtime_request_submitted_notification_failed", { request_id: args.requestId, error: serializeError(error) });
  }
}

export async function notifyOvertimeRequestReturned(args: {
  requestId: string;
  requestNo: string;
  employeeName: string | null;
  employeeEmail: string | null;
  reason: string;
  action: "REJECTED" | "RETURNED";
}) {
  if (!args.employeeEmail) return;
  const label = args.action === "REJECTED" ? "rejected" : "sent back for correction";
  try {
    const body = [
      header(`OVERTIME REQUEST ${args.action}`),
      ``,
      `Hello ${args.employeeName || ""},`,
      ``,
      `Your overtime request ${args.requestNo} has been ${label}.`,
      ``,
      detailBlock([["Reason", args.reason]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.employeeEmail], subject: `[Overtime] Your request ${args.requestNo} was ${label}`, text: body });
  } catch (error) {
    logger.warn("overtime_request_returned_notification_failed", { request_id: args.requestId, error: serializeError(error) });
  }
}

export async function notifyOvertimeClaimSubmitted(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  approverName: string | null;
  approverEmail: string | null;
  title: string;
  approverId?: string | null;
  stepOrder?: number;
  routeVersion?: number;
}) {
  if (!args.approverEmail) return;
  try {
    let emailActionLine = "";
    if (args.approverId && args.stepOrder !== undefined) {
      try {
        const token = await createEmailActionToken({
          userId: args.approverId, docType: "OVERTIME_CLAIM", docId: args.claimId, stepOrder: args.stepOrder, routeVersion: args.routeVersion
        });
        emailActionLine = `EmailAction: ${buildEmailActionUrl(token)}\n`;
      } catch (e) {
        logger.warn("overtime_claim_email_action_token_failed", { claim_id: args.claimId, error: serializeError(e) });
      }
    }
    const body = [
      header("OVERTIME CLAIM — REVIEW REQUIRED"),
      ``,
      `Hello ${args.approverName || ""},`,
      ``,
      `An overtime claim requires your review as ${args.title}.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Employee", args.employeeName]]),
      ``,
      emailActionLine,
      `Please log in to review this claim.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.approverEmail], subject: `[Review Required] Overtime claim ${args.claimNo} from ${args.employeeName || "an employee"}`, text: body });
  } catch (error) {
    logger.warn("overtime_claim_submitted_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyOvertimeClaimReturned(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  employeeEmail: string | null;
  reason: string;
  action: "REJECTED" | "RETURNED";
}) {
  if (!args.employeeEmail) return;
  const label = args.action === "REJECTED" ? "rejected" : "sent back for correction";
  try {
    const body = [
      header(`OVERTIME CLAIM ${args.action}`),
      ``,
      `Hello ${args.employeeName || ""},`,
      ``,
      `Your overtime claim ${args.claimNo} has been ${label}.`,
      ``,
      detailBlock([["Reason", args.reason]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.employeeEmail], subject: `[Overtime] Your claim ${args.claimNo} was ${label}`, text: body });
  } catch (error) {
    logger.warn("overtime_claim_returned_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyOvertimeClaimFinanceReady(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
}) {
  try {
    const recipients = await getCompensationFinanceRecipients();
    if (!recipients.length) return;
    const body = [
      header("OVERTIME CLAIM AWAITING TREASURY"),
      ``,
      `An overtime claim has been fully approved and is now awaiting Treasury.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Employee", args.employeeName]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: recipients.map((r) => r.email), subject: `[Treasury] Overtime claim ${args.claimNo} awaiting Treasury`, text: body });
  } catch (error) {
    logger.warn("overtime_claim_finance_ready_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyOvertimeClaimProcessed(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  employeeEmail: string | null;
  amount: number;
}) {
  if (!args.employeeEmail) return;
  try {
    const body = [
      header("OVERTIME CLAIM PROCESSED"),
      ``,
      `Hello ${args.employeeName || ""},`,
      ``,
      `Your overtime claim has been processed by Finance and sent for settlement.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Amount", fmt(args.amount, "LSL")]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.employeeEmail], subject: `[Overtime] Claim ${args.claimNo} processed and sent for settlement`, text: body });
  } catch (error) {
    logger.warn("overtime_claim_processed_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyOvertimeClaimSettled(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  employeeEmail: string | null;
  amount: number;
  preference: string | null;
}) {
  if (!args.employeeEmail) return;
  const isDays = String(args.preference || "").toUpperCase() === "DAYS";
  try {
    const body = [
      header("OVERTIME CLAIM SETTLED"),
      ``,
      `Hello ${args.employeeName || ""},`,
      ``,
      isDays ? `Your overtime claim has been settled as time credit.` : `Your overtime claim payment has been completed.`,
      ``,
      detailBlock(isDays ? [["Claim No.", args.claimNo]] : [["Claim No.", args.claimNo], ["Amount", fmt(args.amount, "LSL")]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.employeeEmail], subject: `[Overtime] Claim ${args.claimNo} has been settled`, text: body });
  } catch (error) {
    logger.warn("overtime_claim_settled_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

// No more Finance stage — a claim is done the moment its approval chain
// finishes. Converted Hours/Equivalent Days are already known at that point
// (computed at submission, never touched by Finance), so this fires straight
// off the final approval instead of waiting on a payment step.
export async function notifyOvertimeClaimClosed(args: {
  claimId: string;
  claimNo: string;
  employeeName: string | null;
  employeeEmail: string | null;
  convertedHours: number;
  equivalentDays: number;
}) {
  if (!args.employeeEmail) return;
  try {
    const body = [
      header("OVERTIME CLAIM CLOSED"),
      ``,
      `Hello ${args.employeeName || ""},`,
      ``,
      `Your overtime claim has been fully approved and is now closed.`,
      ``,
      detailBlock([["Claim No.", args.claimNo], ["Converted Hours", args.convertedHours.toFixed(2)], ["Equivalent Days", args.equivalentDays.toFixed(2)]]),
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.employeeEmail], subject: `[Overtime] Claim ${args.claimNo} closed — ${args.convertedHours.toFixed(2)} converted hours`, text: body });
  } catch (error) {
    logger.warn("overtime_claim_closed_notification_failed", { claim_id: args.claimId, error: serializeError(error) });
  }
}

export async function notifyStandbyDelegationAssigned(args: {
  delegationId: string;
  managerName: string | null;
  delegateName: string | null;
  delegateEmail: string | null;
  teamName: string | null;
  fromDate: string | null;
  toDate: string | null;
}) {
  if (!args.delegateEmail) return;
  const period = args.fromDate && args.toDate ? `${args.fromDate} to ${args.toDate}` : args.fromDate ? `from ${args.fromDate}` : "until further notice";
  try {
    const body = [
      header("STANDBY ROSTER DELEGATION"),
      ``,
      `Hello ${args.delegateName || ""},`,
      ``,
      `${args.managerName || "Your Section Manager"} has granted you authority to create and maintain the standby roster for ${args.teamName || "their Section"}.`,
      ``,
      detailBlock([["Section", args.teamName], ["Period", period]]),
      ``,
      `You can create and edit rosters for this Section, but publishing remains with the Section Manager.`,
      ``,
      footer()
    ].join("\n");

    await sendMail({ to: [args.delegateEmail], subject: `[Standby] You can now create rosters for ${args.teamName || "a Section"}`, text: body });
  } catch (error) {
    logger.warn("standby_delegation_assigned_notification_failed", { delegation_id: args.delegationId, error: serializeError(error) });
  }
}

// ─── Vendor Contracts — expiry reminders ───────────────────────────────────
const VENDOR_CONTRACT_CHECKPOINT_LABELS: Record<string, string> = {
  CONTRACT_EXPIRY_3_MONTH: "expires in about 3 months",
  CONTRACT_EXPIRY_2_MONTH: "expires in about 2 months",
  CONTRACT_EXPIRY_1_MONTH: "expires in about 1 month",
  CONTRACT_EXPIRY_1_DAY: "expires tomorrow",
  CONTRACT_EXPIRY_SAME_DAY: "has expired"
};

export async function notifyVendorContractExpiring(args: {
  contractId: string;
  contractNumber: string;
  contractTitle: string;
  notificationEmail: string;
  endDate: string;
  checkpointType: string;
}) {
  const recipients = args.notificationEmail.split(/[;,]/).map((e) => e.trim()).filter(Boolean);
  if (!recipients.length) return;
  const stageLabel = VENDOR_CONTRACT_CHECKPOINT_LABELS[args.checkpointType] || "is approaching its expiry date";
  const body = [
    header("VENDOR CONTRACT — EXPIRY REMINDER"),
    ``,
    `Contract ${args.contractNumber} (${args.contractTitle}) ${stageLabel}.`,
    ``,
    detailBlock([["Contract Number", args.contractNumber], ["Title", args.contractTitle], ["End Date", args.endDate]]),
    ``,
    footer()
  ].join("\n");

  await sendMail({ to: recipients, subject: `[Vendor Contracts] ${args.contractNumber} ${stageLabel}`, text: body });
}

// ─── Service Contracts — expiry digest ─────────────────────────────────────
// One email per threshold hit per reminder-cycle run, not one per contract -
// the recipients here are a shared distribution list (Settings-configured,
// not a per-contract key_account_manager field, which the migrated legacy
// data often left blank or inconsistent), so a contract-by-contract flood
// isn't useful to them the way it is for a single named owner.
export async function notifyServiceContractsExpiring(args: {
  recipients: string[];
  daysBefore: number;
  contracts: Array<{ type: "individual" | "company"; contractNumber: string; name: string; expiryDate: string }>;
}) {
  if (!args.recipients.length || !args.contracts.length) return;
  const stageLabel = args.daysBefore === 0 ? "expire today" : `expire in ${args.daysBefore} day${args.daysBefore === 1 ? "" : "s"}`;
  const rows = args.contracts
    .map((c) => `  - ${c.contractNumber} (${c.type === "individual" ? "Individual" : "Company"}) — ${c.name}, expiring ${c.expiryDate}`)
    .join("\n");
  const body = [
    header("SERVICE CONTRACTS — EXPIRY REMINDER"),
    ``,
    `${args.contracts.length} service contract${args.contracts.length === 1 ? "" : "s"} ${stageLabel}:`,
    ``,
    rows,
    ``,
    footer()
  ].join("\n");

  await sendMail({ to: args.recipients, subject: `[Service Contracts] ${args.contracts.length} contract${args.contracts.length === 1 ? "" : "s"} ${stageLabel}`, text: body });
}

// ─── Electronic Signature — routing document approval route ────────────────

export async function notifySignatureTurn(args: {
  documentId: string;
  documentTitle: string;
  approverEmail: string | null;
  approverName: string | null;
  stepLabel: string;
  verificationUrl: string;
}) {
  try {
    if (!args.approverEmail) return;
    const body = [
      header("DOCUMENT AWAITING YOUR SIGNATURE"),
      ``,
      `Hello ${args.approverName || ""},`,
      ``,
      `"${args.documentTitle}" is ready for your signature (${args.stepLabel}).`,
      ``,
      detailBlock([["Document", args.documentTitle], ["Verify code", args.verificationUrl]]),
      ``,
      `Log in to FlowDesk, open Sign a Document → Request Signature, and open this document to add your signature.`,
      ``,
      footer()
    ].join("\n");
    await sendMail({ to: [args.approverEmail], subject: `[Action Required] Sign: ${args.documentTitle}`, text: body });
  } catch (error) {
    logger.warn("signature_turn_notification_failed", { document_id: args.documentId, error: serializeError(error) });
  }
}

// Staff Chat: one email when messages have sat unread for a while (never one
// per message). Email only - chat already pushes each message to the phone.
// Says who wrote and how many, not what: the message text stays in FlowDesk.
export async function notifyChatUnread(args: { email: string; name: string | null; total: number; fromNames: string[]; chatUrl: string }) {
  try {
    const who = args.fromNames.length > 3 ? `${args.fromNames.slice(0, 3).join(", ")} and others` : args.fromNames.join(", ");
    const body = [
      header("UNREAD CHAT MESSAGES"),
      ``,
      `Hello ${args.name || ""},`,
      ``,
      `You have ${args.total} unread chat message${args.total === 1 ? "" : "s"} in FlowDesk from ${who || "a colleague"}.`,
      ``,
      detailBlock([["Open Chat", args.chatUrl]]),
      ``,
      footer()
    ].join("\n");
    await sendMail({ to: [args.email], subject: `FlowDesk Chat: ${args.total} unread message${args.total === 1 ? "" : "s"}`, text: body, emailOnly: true });
  } catch (error) {
    logger.warn("chat_unread_email_failed", { email: args.email, error: serializeError(error) });
  }
}

// Staff Chat urgent message (a "DING"): sent at once to everyone else in the
// chat, even if they muted it.
export async function notifyChatUrgent(args: { email: string; name: string | null; fromName: string; where: string | null; body: string; chatUrl: string }) {
  try {
    const text = [
      header("URGENT CHAT MESSAGE"),
      ``,
      `Hello ${args.name || ""},`,
      ``,
      `${args.fromName} sent you an urgent message in FlowDesk Chat${args.where ? ` (group "${args.where}")` : ""}:`,
      ``,
      args.body.length > 1000 ? `${args.body.slice(0, 999)}…` : args.body,
      ``,
      detailBlock([["Open Chat", args.chatUrl]]),
      ``,
      `You'll get reminder notifications on FlowDesk Mobile until you open the chat.`,
      ``,
      footer()
    ].join("\n");
    await sendMail({ to: [args.email], subject: `URGENT - FlowDesk Chat from ${args.fromName}`, text, emailOnly: true });
  } catch (error) {
    logger.warn("chat_urgent_email_failed", { email: args.email, error: serializeError(error) });
  }
}

export async function notifySignatureRejected(args: {
  documentId: string;
  documentTitle: string;
  creatorEmail: string | null;
  creatorName: string | null;
  rejectedByName: string | null;
  comment: string;
  signedEarlier?: boolean;
}) {
  try {
    if (!args.creatorEmail) return;
    const body = [
      header("DOCUMENT REJECTED"),
      ``,
      `Hello ${args.creatorName || ""},`,
      ``,
      `${args.rejectedByName || "An approver"} rejected "${args.documentTitle}" — its approval route has stopped${args.signedEarlier ? ". You signed it earlier on the route" : ""}.`,
      ``,
      detailBlock([["Reason", args.comment]]),
      ``,
      footer()
    ].join("\n");
    await sendMail({ to: [args.creatorEmail], subject: `[Rejected] ${args.documentTitle}`, text: body });
  } catch (error) {
    logger.warn("signature_rejected_notification_failed", { document_id: args.documentId, error: serializeError(error) });
  }
}

export async function notifySignatureComment(args: {
  documentId: string;
  documentTitle: string;
  toEmail: string | null;
  toName: string | null;
  byName: string | null;
  comment: string;
  yourTurn: boolean;
  openUrl: string;
}) {
  try {
    if (!args.toEmail) return;
    const body = [
      header("COMMENT ON A DOCUMENT"),
      ``,
      `Hello ${args.toName || ""},`,
      ``,
      `${args.byName || "Someone"} commented on "${args.documentTitle}"${args.yourTurn ? " - it is waiting for your signature" : ""}.`,
      ``,
      detailBlock([["Comment", args.comment], ["Open the document", args.openUrl]]),
      ``,
      footer()
    ].join("\n");
    await sendMail({ to: [args.toEmail], subject: `[Comment] ${args.documentTitle}`, text: body });
  } catch (error) {
    logger.warn("signature_comment_notification_failed", { document_id: args.documentId, error: serializeError(error) });
  }
}

export async function notifySignatureCompleted(args: {
  documentId: string;
  documentTitle: string;
  creatorEmail: string | null;
  creatorName: string | null;
}) {
  try {
    if (!args.creatorEmail) return;
    const body = [
      header("DOCUMENT FULLY SIGNED"),
      ``,
      `Hello ${args.creatorName || ""},`,
      ``,
      `Every approver in the route has now signed "${args.documentTitle}".`,
      ``,
      footer()
    ].join("\n");
    await sendMail({ to: [args.creatorEmail], subject: `[Completed] ${args.documentTitle}`, text: body });
  } catch (error) {
    logger.warn("signature_completed_notification_failed", { document_id: args.documentId, error: serializeError(error) });
  }
}

// ─── SLA reminders - a step sitting too long, nudge only ───────────────────

export async function notifySlaReminder(args: {
  docType: string;
  docId: string;
  itemLabel: string; // e.g. "Advance Request", "Clearance", "Change Request", "Signature Request"
  reference: string; // a title or number the approver will recognize
  approverEmail: string | null;
  approverName: string | null;
  hoursPending: number;
}) {
  try {
    if (!args.approverEmail) return;
    const days = Math.floor(args.hoursPending / 24);
    const pendingLabel = days >= 1 ? `${days} day${days === 1 ? "" : "s"}` : `${Math.round(args.hoursPending)} hours`;
    const body = [
      header("REMINDER — STILL AWAITING YOUR ACTION"),
      ``,
      `Hello ${args.approverName || ""},`,
      ``,
      `"${args.reference}" (${args.itemLabel}) has been waiting on your approval for ${pendingLabel}.`,
      ``,
      `This is just a reminder - nothing has changed or been reassigned.`,
      ``,
      footer()
    ].join("\n");
    await sendMail({ to: [args.approverEmail], subject: `[Reminder] ${args.itemLabel} awaiting your action — ${args.reference}`, text: body });
  } catch (error) {
    logger.warn("sla_reminder_notification_failed", { doc_type: args.docType, doc_id: args.docId, error: serializeError(error) });
  }
}


// ─── Employee Contracts (interns & temps) — expiry reminder ────────────────
// Goes to HR only (the configured reminder recipients) - never to the
// employee whose contract it is.
export async function notifyEmployeeContractExpiring(args: {
  recipients: string[];
  contractNo: string;
  personName: string;
  contractType: string;
  position: string | null;
  department: string | null;
  endDate: string;
  daysLeft: number;
}) {
  if (!args.recipients.length) return;
  const when = args.daysLeft <= 0 ? "expires today" : args.daysLeft === 1 ? "expires tomorrow" : `expires in ${args.daysLeft} days`;
  const typeLabel = args.contractType === "INTERN" ? "Intern" : "Temporary";
  const body = [
    header("EMPLOYEE CONTRACT — EXPIRY REMINDER"),
    ``,
    `The ${typeLabel.toLowerCase()} contract for ${args.personName} ${when}. Decide whether to renew or end it before the end date.`,
    ``,
    detailBlock([
      ["Contract", args.contractNo],
      ["Employee", args.personName],
      ["Type", typeLabel],
      ["Position", args.position],
      ["Department", args.department],
      ["End Date", args.endDate]
    ]),
    ``,
    `Log in to FlowDesk and open Contracts > Employee Contracts to renew or end it.`,
    ``,
    footer()
  ].join("\n");
  await sendMail({ to: args.recipients, subject: `[Contracts] ${args.personName}'s ${typeLabel.toLowerCase()} contract ${when}`, text: body });
}

// Sent to the intern/temp themselves - only when HR ticked "Also remind the
// employee" on that contract. Separate wording from HR's reminder.
export async function notifyEmployeeOwnContractExpiring(args: {
  email: string;
  personName: string;
  contractType: string;
  endDate: string;
  daysLeft: number;
}) {
  const when = args.daysLeft <= 0 ? "ends today" : args.daysLeft === 1 ? "ends tomorrow" : `ends in ${args.daysLeft} days`;
  const typeLabel = args.contractType === "INTERN" ? "internship" : "temporary contract";
  const body = [
    header("YOUR CONTRACT — END DATE REMINDER"),
    ``,
    `Hello ${args.personName},`,
    ``,
    `This is a reminder that your ${typeLabel} with Econet Telecom Lesotho ${when} (${args.endDate}).`,
    `If you have questions about what happens next, please contact Human Resources.`,
    ``,
    `This is an automated notification. Please do not reply.`
  ].join("\n");
  await sendMail({ to: [args.email], subject: `Reminder: your ${typeLabel} ${when}`, text: body });
}
