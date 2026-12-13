import { createHash } from 'node:crypto';

export const stripBom = (text: string) => text.replace(/^\uFEFF/, '');
export const normalizeText = (text: string) => stripBom(text).replace(/\r\n?/g, '\n');
export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export function redact(text: string, secrets: readonly string[] = []): string {
  // Strip the entire Telegram endpoint before replacing its token.
  text = text.replace(/https?:\/\/api\.telegram\.org(?::\d+)?\/(?:file\/)?bot[^\s<>"'\x60]+/gi, '[redacted]');
  for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) {
    const forms = new Set([secret, JSON.stringify(secret).slice(1, -1)]);
    try { forms.add(encodeURIComponent(secret)); } catch { /* The raw and JSON forms still apply. */ }
    for (const value of forms) {
      text = text.split(value).join('[redacted]');
    }
  }
  return text
    .replace(/\bAuthorization["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:(?:Bearer|Basic|Bot)\s+)?[^\s,"';}]+)/gi, 'Authorization: [redacted]')
    .replace(/\b(?:Bearer|Basic|Bot)\s+[A-Za-z0-9._~+/=-]{16,}/gi, '[redacted]')
    .replace(/\b(?:AIza[\w-]{35}|ya29\.[\w.-]+|gh[pousr]_[\w]+|github_pat_[\w]+|sk-(?:[\w-]{16,})|\d{6,}(?::|%3A)[\w-]{25,}|[\w-]{23,28}\.[\w-]{6}\.[\w-]{25,})\b/gi, '[redacted]')
    .replace(/\b(?:x-goog-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|bot[_-]?token)["']?\s*[:=]\s*["']?[\w.-]{8,}/gi, '[redacted]');
}

function formatSingleBubble(text: string): string {
  if (!text || text.includes('\n') || text.includes('`') || !/[\p{Script=Han}]/u.test(text)
    || /^\s*(?:[-*•]|\d+[.)、])/u.test(text) || [...text].length > 110) {
    return text;
  }
  const softened = text
    .replace(/(?<=[\p{Script=Han}A-Za-z0-9])\s*——+\s*(?=[\p{Script=Han}A-Za-z0-9])/gu, '，')
    .replace(/^([\p{Script=Han}A-Za-z0-9 -]{1,15}[\p{Script=Han}A-Za-z])。(?=[\p{Script=Han}])/u, '$1，');
  return softened.slice(0, -1).includes('。') ? softened : softened.replace(/。$/u, '');
}

export function splitChatBubbles(text: string): string[] {
  const trimmed = normalizeText(text).trim();
  if (!trimmed) return [];
  if (trimmed.includes('```') || /(?:^|\n)\s*(?:[-*•+]\s|\d+[.)、]\s?|#{1,6}\s|>)/u.test(trimmed)) {
    return [trimmed];
  }
  const parts = trimmed.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2 && parts.length <= 4
    && parts.every((part) => !part.includes('\n') && [...part].length <= 280)) {
    return parts;
  }
  return [trimmed];
}

export function formatChatBubble(text: string): string {
  const bubbles = splitChatBubbles(text);
  if (bubbles.length > 1) return bubbles.map(formatSingleBubble).join('\n\n');
  return formatSingleBubble(text);
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
