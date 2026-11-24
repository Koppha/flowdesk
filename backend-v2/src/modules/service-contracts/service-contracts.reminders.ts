/**
 * Service Contracts - monthly expiry reminders.
 *
 * On a set day of the month (default the 1st), every open contract that
 * expires this month or in the next (monthsBefore - 1) months gets:
 *   - an email to the customer (the contract's email),
 *   - an SMS to the customer (the contract's phone number),
 *   - a copy of the email to the contract's key account manager, and one SMS
 *     per key account manager saying how many of their contracts were reminded,
 * and the staff list (the existing "recipients" setting) gets one summary.
 * With the default 3 months, a contract expiring 28 Nov is reminded on 1 Sep,
 * 1 Oct and 1 Nov.
 *
 * Everything is set under Service Contracts > Settings > Notifications by
 * anyone who can manage the contracts. Dates come from the database clock in
 * Africa/Maseru (PROD2's own clock has run hours fast before).
 */
import { query } from "../../lib/db.js";
import { logger, serializeError } from "../../lib/logger.js";
import { sendDirectMail } from "../../lib/notifications.js";
import { getSmsSettings, normalizeMsisdn, sendSms, shortSms } from "../../lib/sms.js";
import {
  getBooleanSystemSetting, getStringSystemSetting, setStringSystemSetting, SYSTEM_SETTING_KEYS
} from "../../lib/systemSettings.js";

export type ReminderConfig = {
  customerEmail: boolean;
  customerSms: boolean;
  copyKam: boolean;
  monthsBefore: number;
  dayOfMonth: number;
  sendHour: number;
  brand: string;
  smsSender: string;
  emailSubject: string;
  emailBody: string;
  smsText: string;
};

export const DEFAULT_REMINDER_CONFIG: ReminderConfig = {
  customerEmail: true,
  customerSms: true,
  copyKam: true,
  monthsBefore: 3,
  dayOfMonth: 1,
  sendHour: 8,
  brand: "Econet Telecom Lesotho",
  smsSender: "",
  emailSubject: "Your service contract {contractNumber} expires on {expiryDate}",
  emailBody: [
    "Dear {name},",
    "",
    "This is a reminder that your service contract with Econet Telecom Lesotho expires on {expiryDate}.",
    "",
    "Contract number : {contractNumber}",
    "Account number : {accountNumber}",
    "Package : {package}",
    "Expiry date : {expiryDate}",
    "",
    "To renew it, please contact {kamContact} or visit any Econet shop.",
    "",
    "Thank you for choosing Econet Telecom Lesotho."
  ].join("\n"),
  smsText: "Dear {name}, your Econet service contract {contractNumber} expires on {expiryDate}. To renew, contact {kamContact} or visit any Econet shop."
};

export const REMINDER_PLACEHOLDERS = [
  "{name}", "{contractNumber}", "{accountNumber}", "{package}", "{expiryDate}", "{kamName}", "{kamEmail}", "{kamContact}"
];

export async function getReminderConfig(): Promise<ReminderConfig> {
  const raw = await getStringSystemSetting(SYSTEM_SETTING_KEYS.serviceContractsReminderConfig, "");
  let saved: Partial<ReminderConfig> = {};
  try { saved = raw ? JSON.parse(raw) : {}; } catch { saved = {}; }
  return { ...DEFAULT_REMINDER_CONFIG, ...saved };
}

export async function saveReminderConfig(c: ReminderConfig) {
  await setStringSystemSetting(SYSTEM_SETTING_KEYS.serviceContractsReminderConfig, JSON.stringify(c));
}

// ── Who is due ──────────────────────────────────────────────────────────

type DueContract = {
  type: "individual" | "company";
  id: string;
  contractNumber: string;
  accountNumber: string;
  name: string;
  displayName: string;
  email: string | null;
  phone: string | null;
  packageName: string;
  expiryDate: string;
  kamId: string | null;
  kamName: string | null;
  kamEmail: string | null;
  kamPhone: string | null;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const validEmail = (e: string | null | undefined) => (e && EMAIL_RE.test(e.trim()) ? e.trim() : null);

/** Today in Lesotho, from the database clock. */
async function lesothoNow() {
  const r = await query<{ today: string; hour: number; month_start: string }>(
    `SELECT (now() AT TIME ZONE 'Africa/Maseru')::date::text AS today,
            extract(hour FROM now() AT TIME ZONE 'Africa/Maseru')::int AS hour,
            date_trunc('month', now() AT TIME ZONE 'Africa/Maseru')::date::text AS month_start`
  );
  return r[0];
}

/** The date the next reminders go out (today if today is the day and it hasn't passed). */
async function nextRunDate(cfg: ReminderConfig): Promise<string> {
  const r = await query<{ d: string }>(
    `WITH n AS (SELECT (now() AT TIME ZONE 'Africa/Maseru')::date AS today)
     SELECT CASE WHEN (date_trunc('month', today) + ($1::int - 1) * interval '1 day')::date >= today
                 THEN (date_trunc('month', today) + ($1::int - 1) * interval '1 day')::date
                 ELSE (date_trunc('month', today) + interval '1 month' + ($1::int - 1) * interval '1 day')::date END::text AS d
       FROM n`,
    [cfg.dayOfMonth]
  );
  return r[0].d;
}

/** Open, visible contracts expiring from `fromDate` up to the end of the window starting at `monthStart`. */
async function dueContracts(fromDate: string, monthStart: string, monthsBefore: number): Promise<DueContract[]> {
  const params = [fromDate, monthStart, monthsBefore];
  const window = `c.status_code = 'OPEN' AND c.is_active = true
      AND c.expiry_date >= $1::date
      AND c.expiry_date < ($2::date + ($3::int * interval '1 month'))::date`;
  const kam = `u.id AS kam_id, u.full_name AS kam_name, u.email AS kam_email, u.phone AS kam_phone`;
  const ind = await query<any>(
    `SELECT c.id, c.contract_number, c.account_number, c.first_name, c.surname, c.email, c.msisdn, c.alternative_number,
            c.expiry_date::text AS expiry_date, coalesce(p.name, c.service_package_code) AS package_name, ${kam}
       FROM individual_service_contracts c
       LEFT JOIN service_packages p ON p.code = c.service_package_code
       LEFT JOIN users u ON u.id = c.key_account_manager_id AND u.is_active
      WHERE ${window}
      ORDER BY c.expiry_date, c.contract_number`,
    params
  );
  const com = await query<any>(
    `SELECT c.id, c.contract_number, c.account_number, c.company_name, c.contact_name, c.contact_email, c.contract_user_email,
            c.msisdn, c.contact_number, c.alternative_number,
            c.expiry_date::text AS expiry_date, coalesce(p.name, c.service_package_code) AS package_name, ${kam}
       FROM company_service_contracts c
       LEFT JOIN service_packages p ON p.code = c.service_package_code
       LEFT JOIN users u ON u.id = c.key_account_manager_id AND u.is_active
      WHERE ${window}
      ORDER BY c.expiry_date, c.contract_number`,
    params
  );
  const kamOf = (r: any) => ({ kamId: r.kam_id ?? null, kamName: r.kam_name ?? null, kamEmail: validEmail(r.kam_email), kamPhone: r.kam_phone ?? null });
  return [
    ...ind.map((r) => ({
      type: "individual" as const, id: r.id, contractNumber: r.contract_number, accountNumber: r.account_number,
      name: `${r.first_name} ${r.surname}`.trim(), displayName: `${r.first_name} ${r.surname}`.trim(),
      email: validEmail(r.email), phone: normalizeMsisdn(r.msisdn) || normalizeMsisdn(r.alternative_number),
      packageName: r.package_name, expiryDate: r.expiry_date, ...kamOf(r)
    })),
    ...com.map((r) => ({
      type: "company" as const, id: r.id, contractNumber: r.contract_number, accountNumber: r.account_number,
      name: (r.contact_name || r.company_name || "").trim(), displayName: r.company_name,
      email: validEmail(r.contact_email) || validEmail(r.contract_user_email),
      phone: normalizeMsisdn(r.msisdn) || normalizeMsisdn(r.contact_number) || normalizeMsisdn(r.alternative_number),
      packageName: r.package_name, expiryDate: r.expiry_date, ...kamOf(r)
    }))
  ];
}

// ── Messages ────────────────────────────────────────────────────────────

function fmtDate(iso: string) {
  const d = new Date(iso + "T00:00:00Z");
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

function fill(template: string, c: DueContract, forSms = false) {
  const kamContact = c.kamName
    ? (forSms ? `${c.kamName}${c.kamPhone ? ` on ${c.kamPhone}` : ""}` : `your key account manager, ${c.kamName}${c.kamEmail ? ` (${c.kamEmail})` : ""}`)
    : "us";
  const values: Record<string, string> = {
    name: c.name || c.displayName, contractNumber: c.contractNumber, accountNumber: c.accountNumber,
    package: c.packageName || "", expiryDate: fmtDate(c.expiryDate),
    kamName: c.kamName || "", kamEmail: c.kamEmail || "", kamContact
  };
  return template.replace(/\{(\w+)\}/g, (m, k) => (k in values ? values[k] : m));
}

function customerEmailText(cfg: ReminderConfig, c: DueContract) {
  // Lines 0-1 are the brand + title that textToHtml lifts into the header.
  return [cfg.brand, "Service contract expiry reminder", fill(cfg.emailBody, c)].join("\n");
}

function kamCopyText(c: DueContract, sentTo: string[]) {
  return [
    "FlowDesk",
    "Copy: service contract expiry reminder",
    `Hello ${c.kamName || ""},`,
    "",
    `As the key account manager for ${c.displayName}, this is your copy of the expiry reminder sent to them today.`,
    "",
    `Contract : ${c.contractNumber}`,
    `Account : ${c.accountNumber}`,
    `Package : ${c.packageName}`,
    `Expiry date : ${fmtDate(c.expiryDate)}`,
    `Sent to : ${sentTo.length ? sentTo.join(", ") : "nobody - no valid email or phone number on the contract"}`,
    "",
    "Please follow up with the customer about renewing."
  ].join("\n");
}

// ── Sending, one claimed row per message ────────────────────────────────

/** Insert the log row first; only the server that inserts it sends. */
async function claim(c: { type: string; id: string; expiryDate: string }, monthStart: string, channel: string, recipient: string) {
  const r = await query<{ id: string }>(
    `INSERT INTO service_contract_reminders (contract_type, contract_id, expiry_date, remind_month, channel, recipient)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING id`,
    [c.type, c.id, c.expiryDate, monthStart, channel, recipient]
  );
  return r[0]?.id ?? null;
}

async function finish(id: string, ok: boolean, error?: string) {
  await query(
    `UPDATE service_contract_reminders SET status = $2, error = $3, sent_at = CASE WHEN $2 = 'SENT' THEN now() ELSE sent_at END WHERE id = $1`,
    [id, ok ? "SENT" : "FAILED", error ? error.slice(0, 500) : null]
  );
}

async function sendEmailLogged(rowId: string, to: string, subject: string, text: string, brand: string, footerText: string) {
  try {
    await sendDirectMail({ to, subject, text, brand, footerText });
    await finish(rowId, true);
    return true;
  } catch (err: any) {
    await finish(rowId, false, String(err?.message || err));
    return false;
  }
}

async function sendSmsLogged(rowId: string, to: string, text: string, sender: string) {
  const r = await sendSms(to, text, { kind: "SERVICE_CONTRACT_REMINDER", sender });
  await finish(rowId, r.ok, r.ok ? undefined : r.response);
  return r.ok;
}

type RunResult = {
  ran: boolean;
  reason?: string;
  contracts: number;
  emails: number; emailsFailed: number;
  sms: number; smsFailed: number;
  kamCopies: number;
  noContact: number;
};

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

export async function runMonthlyReminders(opts: { force?: boolean } = {}): Promise<RunResult> {
  const result: RunResult = { ran: false, contracts: 0, emails: 0, emailsFailed: 0, sms: 0, smsFailed: 0, kamCopies: 0, noContact: 0 };
  const enabled = await getBooleanSystemSetting(SYSTEM_SETTING_KEYS.serviceContractsNotificationsEnabled, false);
  if (!enabled) return { ...result, reason: "Reminders are switched off" };
  const cfg = await getReminderConfig();
  const now = await lesothoNow();
  const dayOfMonth = Number(now.today.slice(8, 10));
  if (!opts.force && (dayOfMonth !== cfg.dayOfMonth || now.hour < cfg.sendHour)) return { ...result, reason: "Not the reminder day yet" };

  // One server runs a month's reminders; the per-message claims below also
  // stop anything being sent twice if a run is repeated.
  const runRow = await claim({ type: "run", id: ZERO_UUID, expiryDate: now.month_start }, now.month_start, "RUN", "all");
  if (!runRow && !opts.force) return { ...result, reason: "Already ran this month" };

  const smsReady = (await getSmsSettings()).enabled;
  const due = await dueContracts(now.today, now.month_start, cfg.monthsBefore);
  result.contracts = due.length;
  const footer = `This is an automated reminder from ${cfg.brand}. Please do not reply to this email.`;
  const kamTally = new Map<string, { phone: string | null; count: number }>();
  const summary: Array<DueContract & { sentTo: string[] }> = [];

  for (const c of due) {
    const sentTo: string[] = [];
    if (cfg.customerEmail && c.email) {
      const id = await claim(c, now.month_start, "EMAIL", c.email.toLowerCase());
      if (id) {
        const ok = await sendEmailLogged(id, c.email, fill(cfg.emailSubject, c), customerEmailText(cfg, c), cfg.brand, footer);
        if (ok) { result.emails++; sentTo.push(c.email); } else result.emailsFailed++;
      }
    }
    if (cfg.customerSms && c.phone && smsReady) {
      const id = await claim(c, now.month_start, "SMS", c.phone);
      if (id) {
        const ok = await sendSmsLogged(id, c.phone, shortSms(fill(cfg.smsText, c, true)), cfg.smsSender);
        if (ok) { result.sms++; sentTo.push(`SMS ${c.phone}`); } else result.smsFailed++;
      }
    }
    if (!(cfg.customerEmail && c.email) && !(cfg.customerSms && c.phone)) result.noContact++;
    if (cfg.copyKam && c.kamEmail) {
      const id = await claim(c, now.month_start, "KAM_EMAIL", c.kamEmail.toLowerCase());
      if (id) {
        const ok = await sendEmailLogged(id, c.kamEmail, `[Service Contracts] Copy: ${c.displayName} (${c.contractNumber}) expires ${fmtDate(c.expiryDate)}`,
          kamCopyText(c, sentTo), "FlowDesk", "This is an automated notification from FlowDesk. Please do not reply to this email.");
        if (ok) result.kamCopies++;
      }
      const t = kamTally.get(c.kamId!) || { phone: c.kamPhone, count: 0 };
      t.count++;
      kamTally.set(c.kamId!, t);
    }
    summary.push({ ...c, sentTo });
  }

  // One SMS per key account manager, not one per contract.
  if (cfg.copyKam && cfg.customerSms && smsReady) {
    for (const [kamId, t] of kamTally) {
      const phone = normalizeMsisdn(t.phone);
      if (!phone) continue;
      const id = await claim({ type: "kam", id: kamId, expiryDate: now.month_start }, now.month_start, "KAM_SMS", phone);
      if (!id) continue;
      await sendSmsLogged(id, phone,
        `FlowDesk: expiry reminders went to ${t.count} of your service contract${t.count === 1 ? "" : "s"} today. Your copies are in your email.`, "");
    }
  }

  // Staff summary (the existing recipients list).
  const recipientsRaw = await getStringSystemSetting(SYSTEM_SETTING_KEYS.serviceContractsNotificationRecipients, "");
  const staff = (recipientsRaw || "").split(/[;,]/).map((e) => e.trim()).filter((e) => EMAIL_RE.test(e));
  if (staff.length && due.length) {
    const lines = summary.map((c) =>
      `${c.contractNumber} : ${c.displayName}, expires ${fmtDate(c.expiryDate)}, KAM ${c.kamName || "none"}, sent to ${c.sentTo.length ? c.sentTo.join(" + ") : "nobody (no contact details)"}`);
    const text = [
      "FlowDesk",
      "Service contracts expiry reminders",
      `Today's reminders went out for ${due.length} open contract${due.length === 1 ? "" : "s"} expiring in the next ${cfg.monthsBefore} month${cfg.monthsBefore === 1 ? "" : "s"}.`,
      "",
      `Emails sent : ${result.emails}${result.emailsFailed ? ` (${result.emailsFailed} failed)` : ""}`,
      `SMS sent : ${result.sms}${result.smsFailed ? ` (${result.smsFailed} failed)` : ""}${cfg.customerSms && !smsReady ? " (SMS is switched off under Settings > SMS notifications)" : ""}`,
      `Key account manager copies : ${result.kamCopies}`,
      `No email or phone on the contract : ${result.noContact}`,
      "",
      ...lines
    ].join("\n");
    for (const to of staff) {
      const id = await claim({ type: "summary", id: ZERO_UUID, expiryDate: now.month_start }, now.month_start, "STAFF_SUMMARY", to.toLowerCase());
      if (id) await sendEmailLogged(id, to, `[Service Contracts] Expiry reminders sent for ${due.length} contract${due.length === 1 ? "" : "s"}`,
        text, "FlowDesk", "This is an automated notification from FlowDesk. Please do not reply to this email.");
    }
  }

  if (runRow) await finish(runRow, true);
  result.ran = true;
  logger.info("service_contract_reminders_run", { ...result, month: now.month_start });
  return result;
}

// ── Preview + test ──────────────────────────────────────────────────────

export async function previewNextRun() {
  const cfg = await getReminderConfig();
  const enabled = await getBooleanSystemSetting(SYSTEM_SETTING_KEYS.serviceContractsNotificationsEnabled, false);
  const runDate = await nextRunDate(cfg);
  const monthStart = runDate.slice(0, 8) + "01";
  const due = await dueContracts(runDate, monthStart, cfg.monthsBefore);
  const smsReady = (await getSmsSettings()).enabled;
  const lastRun = await query<{ remind_month: string; created_at: string }>(
    `SELECT remind_month::text, created_at FROM service_contract_reminders WHERE channel = 'RUN' ORDER BY created_at DESC LIMIT 1`
  );
  return {
    enabled,
    runDate,
    smsGatewayOn: smsReady,
    contracts: due.length,
    withEmail: due.filter((c) => c.email).length,
    withPhone: due.filter((c) => c.phone).length,
    withKam: due.filter((c) => c.kamEmail).length,
    noContact: due.filter((c) => !c.email && !c.phone).length,
    lastRun: lastRun[0] || null,
    sample: due.slice(0, 50).map((c) => ({
      type: c.type, id: c.id, contractNumber: c.contractNumber, name: c.displayName, expiryDate: c.expiryDate,
      email: c.email, phone: c.phone, kamName: c.kamName
    }))
  };
}

/** Sends the customer email and SMS, filled in with a sample contract, to the person testing. */
export async function sendTestReminder(me: { email: string | null; phone: string | null; name: string | null }, cfg: ReminderConfig) {
  const sample: DueContract = {
    type: "individual", id: ZERO_UUID, contractNumber: "IND000123", accountNumber: "1234567",
    name: me.name || "Customer", displayName: me.name || "Customer", email: me.email, phone: normalizeMsisdn(me.phone),
    packageName: "Sample package", expiryDate: new Date(Date.now() + 60 * 86400_000).toISOString().slice(0, 10),
    kamId: null, kamName: me.name, kamEmail: me.email, kamPhone: me.phone
  };
  const out: { email: string; sms: string } = { email: "not sent", sms: "not sent" };
  if (cfg.customerEmail) {
    if (!sample.email) out.email = "You have no email address on your profile";
    else {
      try {
        await sendDirectMail({ to: sample.email, subject: `[TEST] ${fill(cfg.emailSubject, sample)}`, text: customerEmailText(cfg, sample), brand: cfg.brand,
          footerText: `This is an automated reminder from ${cfg.brand}. Please do not reply to this email.` });
        out.email = `Sent to ${sample.email}`;
      } catch (err) {
        out.email = `Failed: ${String((err as any)?.message || err)}`;
        logger.warn("service_contract_test_email_failed", { error: serializeError(err) });
      }
    }
  } else out.email = "Customer email is switched off";
  if (cfg.customerSms) {
    if (!sample.phone) out.sms = "You have no valid mobile number on your profile";
    else {
      const r = await sendSms(sample.phone, shortSms(fill(cfg.smsText, sample, true)), { kind: "SERVICE_CONTRACT_REMINDER_TEST", sender: cfg.smsSender });
      out.sms = r.ok ? `Sent to ${sample.phone}` : `Failed: ${r.response}`;
    }
  } else out.sms = "Customer SMS is switched off";
  return out;
}

/** Reminders logged for one contract (newest first), for its detail page. */
export async function remindersForContract(type: string, id: string) {
  return query<any>(
    `SELECT remind_month::text, expiry_date::text, channel, recipient, status, error, created_at, sent_at
       FROM service_contract_reminders
      WHERE contract_type = $1 AND contract_id = $2
      ORDER BY created_at DESC LIMIT 100`,
    [type, id]
  );
}
