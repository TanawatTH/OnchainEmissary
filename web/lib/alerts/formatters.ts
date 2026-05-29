import type { AlertPayload } from "./types";

const ARBISCAN_PREFIX = "https://arbiscan.io/address/";
// Threshold below which `shorten` is a no-op. 12 = "0x" + 4 + "…" + 4 + safety,
// which is the shortest form that's still distinguishable from a typo.
const SHORTEN_MIN_LENGTH = 12;

function arbiscanLink(payload: AlertPayload): string | undefined {
  if (payload.link) return payload.link;
  if (payload.contractAddress) {
    return `${ARBISCAN_PREFIX}${payload.contractAddress}`;
  }
  return undefined;
}

function shorten(addr: string): string {
  if (addr.length < SHORTEN_MIN_LENGTH) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

/**
 * #13: Telegram MarkdownV2 escape tables.
 *
 * Telegram's docs (core.telegram.org/bots/api#markdownv2-style) say every
 * occurrence of these characters in body text must be preceded by a backslash:
 *
 *   _ * [ ] ( ) ~ ` > # + - = | { } . !
 *
 * Inside code blocks (` `…` `, ` ```…``` `) only backtick and backslash escape.
 * Inside the URL part of an inline link `(…)` only ) and \ escape.
 *
 * Without proper escaping, a user-controllable payload title like
 * `Test (https://evil.com)` would render as a clickable link, which is exactly
 * the injection vector flagged in the review.
 */
const MDV2_BODY = /([_*[\]()~`>#+\-=|{}.!\\])/g;
const MDV2_CODE = /([`\\])/g;
const MDV2_LINK_URL = /([)\\])/g;

function escapeMdV2Body(text: string): string {
  return text.replace(MDV2_BODY, "\\$1");
}
function escapeMdV2Code(text: string): string {
  return text.replace(MDV2_CODE, "\\$1");
}
function escapeMdV2LinkUrl(text: string): string {
  return text.replace(MDV2_LINK_URL, "\\$1");
}

/** Telegram MarkdownV2 — strict escape. parse_mode must be set to MarkdownV2. */
export function formatTelegram(payload: AlertPayload): string {
  const lines: string[] = [];
  const flag = payload.isTest ? "*\\[TEST\\]* " : "";
  lines.push(`${flag}*${escapeMdV2Body(payload.title)}*`);
  lines.push("");
  lines.push(escapeMdV2Body(payload.body));

  if (payload.eventSignature) {
    lines.push("");
    lines.push("`" + escapeMdV2Code(payload.eventSignature) + "`");
  }
  if (payload.contractAddress) {
    lines.push("");
    lines.push(
      `${escapeMdV2Body("Contract:")} \`${escapeMdV2Code(payload.contractAddress)}\``
    );
  }
  const link = arbiscanLink(payload);
  if (link) {
    lines.push("");
    lines.push(`[View on Arbiscan](${escapeMdV2LinkUrl(link)})`);
  }
  lines.push("");
  lines.push("_— OnchainEmissary_");
  return lines.join("\n");
}

/** Discord supports its own markdown subset + embeds. We send both a content line and an embed. */
export function formatDiscord(payload: AlertPayload): {
  content: string;
  embeds: unknown[];
} {
  const flag = payload.isTest ? "🧪 **TEST** · " : "🛎 ";
  const content = `${flag}${payload.title}`;
  const fields: { name: string; value: string; inline?: boolean }[] = [];

  if (payload.eventSignature) {
    fields.push({
      name: "Event",
      value: `\`${payload.eventSignature}\``,
    });
  }
  if (payload.contractAddress) {
    fields.push({
      name: "Contract",
      value: `\`${payload.contractAddress}\``,
      inline: true,
    });
  }
  if (payload.topic0) {
    fields.push({
      name: "topic0",
      value: `\`${shorten(payload.topic0)}\``,
      inline: true,
    });
  }

  const embed: Record<string, unknown> = {
    description: payload.body,
    color: payload.isTest ? 0xfbbf24 : 0x22d3ee,
    footer: { text: "OnchainEmissary" },
    timestamp: new Date().toISOString(),
  };
  if (fields.length > 0) embed.fields = fields;
  const link = arbiscanLink(payload);
  if (link) embed.url = link;

  return { content, embeds: [embed] };
}

export function formatEmail(payload: AlertPayload): {
  subject: string;
  text: string;
  html: string;
} {
  const flag = payload.isTest ? "[TEST] " : "";
  const subject = `${flag}${payload.title}`;
  const link = arbiscanLink(payload);

  const textLines: string[] = [
    payload.title,
    "",
    payload.body,
  ];
  if (payload.eventSignature) textLines.push("", `Event: ${payload.eventSignature}`);
  if (payload.contractAddress) textLines.push(`Contract: ${payload.contractAddress}`);
  if (payload.topic0) textLines.push(`topic0: ${payload.topic0}`);
  if (link) textLines.push("", `View: ${link}`);
  textLines.push("", "— OnchainEmissary");

  const html = `<!doctype html>
<html><body style="margin:0;padding:0;background:#04060d;color:#f5f8ff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#04060d;padding:32px 0;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#0b101e;border:1px solid rgba(120,150,220,0.18);border-radius:14px;overflow:hidden;">
        <tr><td style="padding:24px 28px;border-bottom:1px solid rgba(120,150,220,0.12);">
          <div style="font-family:ui-monospace,Menlo,monospace;font-size:11px;letter-spacing:0.16em;text-transform:uppercase;color:#22d3ee;">
            Onchain Emissary${payload.isTest ? " · TEST" : ""}
          </div>
        </td></tr>
        <tr><td style="padding:28px;">
          <div style="font-size:22px;font-weight:600;color:#f5f8ff;margin-bottom:14px;letter-spacing:-0.01em;">
            ${escapeHtml(payload.title)}
          </div>
          <div style="font-size:14px;line-height:1.6;color:#aab3cc;margin-bottom:20px;">
            ${escapeHtml(payload.body)}
          </div>
          ${payload.eventSignature ? `<div style="font-family:ui-monospace,Menlo,monospace;font-size:12px;color:#22d3ee;background:rgba(34,211,238,0.08);border:1px solid rgba(34,211,238,0.25);padding:8px 12px;border-radius:6px;margin-bottom:8px;">${escapeHtml(payload.eventSignature)}</div>` : ""}
          ${payload.contractAddress ? `<div style="font-family:ui-monospace,Menlo,monospace;font-size:12px;color:#aab3cc;margin-bottom:8px;"><span style="color:#5a627a;">Contract&nbsp;&nbsp;</span>${escapeHtml(payload.contractAddress)}</div>` : ""}
          ${payload.topic0 ? `<div style="font-family:ui-monospace,Menlo,monospace;font-size:12px;color:#aab3cc;margin-bottom:20px;"><span style="color:#5a627a;">topic0&nbsp;&nbsp;</span>${escapeHtml(payload.topic0)}</div>` : ""}
          ${link ? `<a href="${escapeHtml(link)}" style="display:inline-block;background:linear-gradient(180deg,#34e6f9 0%,#22d3ee 100%);color:#04060d;font-family:ui-monospace,Menlo,monospace;font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;padding:10px 18px;border-radius:8px;text-decoration:none;">View on Arbiscan →</a>` : ""}
        </td></tr>
        <tr><td style="padding:16px 28px;border-top:1px solid rgba(120,150,220,0.12);font-size:11px;color:#5a627a;">
          You received this because your address is registered with OnchainEmissary.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

  return { subject, text: textLines.join("\n"), html };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** X / Twitter: 280-char limit. Truncate body if needed. */
export function formatX(payload: AlertPayload): string {
  const flag = payload.isTest ? "🧪 [TEST] " : "🛎 ";
  let text = `${flag}${payload.title}`;
  if (payload.contractAddress) {
    text += `\nContract: ${shorten(payload.contractAddress)}`;
  }
  if (payload.eventName) {
    text += `\nEvent: ${payload.eventName}`;
  }
  const link = arbiscanLink(payload);
  if (link) text += `\n${link}`;
  if (text.length > 280) text = text.slice(0, 277) + "…";
  return text;
}
