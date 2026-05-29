import type {
  AlertPayload,
  ChannelSender,
  Destination,
  DeliveryResult,
} from "../types";
import { formatEmail } from "../formatters";

// nodemailer is loaded lazily so the module doesn't crash if it's not installed
// (e.g. during an early static build) — we only need it when sending.
type Transporter = {
  sendMail: (mail: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html: string;
  }) => Promise<{ messageId: string; response?: string }>;
};

let cachedTransporter: Transporter | null = null;

// E1: bound how long any SMTP step can block a dispatch slot. Without these
// nodemailer falls back to OS defaults (minutes for connect, indefinite for
// idle socket) — a hung SMTP server would pin the watcher's concurrency pool
// for far longer than the 10s tick interval.
const SMTP_CONNECTION_TIMEOUT_MS = 15_000;
const SMTP_GREETING_TIMEOUT_MS = 10_000;
const SMTP_SOCKET_TIMEOUT_MS = 15_000;

// E3: validate SMTP_PORT at config-check time so a typo surfaces as a clear
// "not configured" message instead of a runtime nodemailer error.
function getPort(): number | null {
  const raw = process.env.SMTP_PORT;
  if (raw === undefined || raw === "") return 587;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

async function getTransporter(): Promise<Transporter> {
  if (cachedTransporter) return cachedTransporter;
  const nodemailer = await import("nodemailer");
  const port = getPort() ?? 587;
  cachedTransporter = nodemailer.default.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: process.env.SMTP_SECURE === "true" || port === 465,
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    // #5: require BOTH user and pass — partial credentials produce a cryptic
    // "Missing credentials" failure inside nodemailer otherwise.
    auth:
      process.env.SMTP_USER && process.env.SMTP_PASS
        ? {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS,
          }
        : undefined,
  }) as unknown as Transporter;
  return cachedTransporter;
}

// #16: cheap pre-flight check on EMAIL_FROM — catches typos like
// `EMAIL_FROM=foo` (no domain) before we attempt SMTP.
function isValidFrom(value: string): boolean {
  // Accept either `addr@host.tld` or `Display Name <addr@host.tld>`.
  const bare = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const named = /<([^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)>\s*$/;
  return bare.test(value.trim()) || named.test(value.trim());
}

function isValidEmail(addr: string): boolean {
  // Pragmatic check; SMTP server is the real validator.
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr);
}

export const emailSender: ChannelSender = {
  channel: "email",

  isConfigured() {
    if (!process.env.SMTP_HOST) return false;
    if (!process.env.EMAIL_FROM) return false;
    if (!isValidFrom(process.env.EMAIL_FROM)) return false;
    if (getPort() === null) return false;
    return true;
  },

  missingConfigReason() {
    const missing: string[] = [];
    if (!process.env.SMTP_HOST) missing.push("SMTP_HOST");
    if (!process.env.EMAIL_FROM) missing.push("EMAIL_FROM");
    if (missing.length > 0) {
      return `Email SMTP is not configured. Set ${missing.join(", ")} in .env.`;
    }
    if (
      process.env.EMAIL_FROM &&
      !isValidFrom(process.env.EMAIL_FROM)
    ) {
      return `EMAIL_FROM is malformed. Expected "addr@host.tld" or "Name <addr@host.tld>".`;
    }
    if (getPort() === null) {
      return `SMTP_PORT must be an integer between 1 and 65535 (got "${process.env.SMTP_PORT}").`;
    }
    return null;
  },

  async send(
    dest: Destination,
    payload: AlertPayload
  ): Promise<DeliveryResult> {
    const from = process.env.EMAIL_FROM;
    if (!from || !process.env.SMTP_HOST) {
      return {
        channel: "email",
        ok: false,
        error: "Email SMTP not configured",
      };
    }
    if (!dest.recipient || !isValidEmail(dest.recipient)) {
      return {
        channel: "email",
        ok: false,
        error: "Recipient is not a valid email address",
      };
    }

    const { subject, text, html } = formatEmail(payload);

    try {
      const transporter = await getTransporter();
      const info = await transporter.sendMail({
        from,
        to: dest.recipient,
        subject,
        text,
        html,
      });
      return {
        channel: "email",
        recipient: dest.recipient,
        ok: true,
        externalId: info.messageId,
      };
    } catch (err) {
      return {
        channel: "email",
        recipient: dest.recipient,
        ok: false,
        error: (err as Error).message,
      };
    }
  },
};
