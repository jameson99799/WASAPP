import type { Contact, GroupParticipant } from './types';
import { COUNTRY_REGIONS, regionOf } from './timezone';

export function digitsOf(value: unknown): string {
  return String(value ?? '').replace(/\D/g, '');
}

export function countryCodeOf(digits: string): string {
  const clean = digitsOf(digits);
  if (!clean) return '';
  const prefixes = Object.keys(COUNTRY_REGIONS).sort((a, b) => b.length - a.length);
  return prefixes.find((prefix) => clean.startsWith(prefix)) ?? '';
}

/** +86 152 0653 7767 / +90 530 172 99 61 — no extra digits, just readable grouping. */
export function formatPhone(value: unknown): string {
  const digits = digitsOf(value);
  if (!digits) return '';
  const code = countryCodeOf(digits);
  const rest = code ? digits.slice(code.length) : digits;
  if (!code) return `+${digits}`;
  const groups: string[] = [];
  let remaining = rest;
  const sizes = rest.length >= 11 ? [3, 4, 4] : rest.length === 10 ? [3, 3, 2, 2] : rest.length === 9 ? [3, 3, 3] : [3];
  let index = 0;
  while (remaining.length > 0) {
    const size = sizes[Math.min(index, sizes.length - 1)];
    groups.push(remaining.slice(0, size));
    remaining = remaining.slice(size);
    index += 1;
  }
  return `+${code} ${groups.filter(Boolean).join(' ')}`.trim();
}

export function isNumericName(name: string | null | undefined): boolean {
  const text = String(name ?? '').trim();
  return !text || /^[+\d\s()-]+$/.test(text);
}

/**
 * Names that carry no identity: empty, literal "null"/"undefined", the generic
 * "群成员", or punctuation-only strings ("。", "...", "~"). Such a name must
 * never become a chat title or a notification sender; the number is shown
 * instead. Emoji-only names are intentional and stay.
 */
export function isPlaceholderName(name: string | null | undefined): boolean {
  const text = String(name ?? '').trim();
  if (!text) return true;
  if (/^(null|undefined|none|nan|群成员|\?+)$/i.test(text)) return true;
  return !/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(text);
}

/** True when a name is worth showing (not a phone number and not a placeholder). */
export function usableName(name: string | null | undefined): boolean {
  return !isNumericName(name) && !isPlaceholderName(name);
}

/** Title shown in the chat list and header, like WhatsApp Web. */
export function contactTitle(contact: Contact | null | undefined, isGroup = false): string {
  if (!contact) return '';
  if (isGroup) {
    // A group subject may legitimately be all digits ("222"): only reject
    // empty/placeholder names here, never numeric ones.
    return !isPlaceholderName(contact.name) ? contact.name : '群组';
  }
  const digits = digitsOf(contact.waId);
  const unresolvedLid = Boolean(contact.lid && digits && digits === digitsOf(contact.lid));
  if (usableName(contact.name) && (contact.isMyContact || unresolvedLid)) return contact.name;
  if (unresolvedLid) {
    const push = String(contact.pushName ?? '').trim();
    if (usableName(push)) return push;
    return '未知号码';
  }
  if (contact.isMyContact && usableName(contact.name)) return contact.name;
  return formatPhone(contact.waId) || (usableName(contact.name) ? contact.name : '');
}

/** Second line: @username, ~pushName, or the phone number. */
export function contactSubtitle(contact: Contact | null | undefined, isGroup = false): string {
  if (!contact) return '';
  if (isGroup) return contact.about || '';
  if (contact.username) return `@${contact.username.replace(/^@/, '')}`;
  const push = String(contact.pushName ?? '').trim();
  const title = contactTitle(contact, false);
  if (usableName(push) && push !== title) return `~${push}`;
  const phone = formatPhone(contact.waId);
  return phone && phone !== title ? phone : '';
}

export function findParticipant(message: { senderId: string | null; senderPhone: string | null }, participants: GroupParticipant[]): GroupParticipant | null {
  const raw = String(message.senderId ?? '').replace(/:\d+(?=@)/, '').replace(/@s\.whatsapp\.net$/i, '@c.us');
  const digits = digitsOf(raw);
  const privacy = /@lid$/i.test(raw) || (!raw.includes('@') && digits.length >= 14);
  const explicitPhone = digitsOf(message.senderPhone);
  const phone = explicitPhone && (!privacy || explicitPhone !== digits) ? explicitPhone : !privacy ? digits : '';
  return participants.find((p) => {
    if (privacy && ((p.lid && digitsOf(p.lid) === digits) || (p.lids ?? []).some((lid) => digitsOf(lid) === digits) || p.jid === `${digits}@lid` || p.waId === `${digits}@lid`)) return true;
    if (!phone) return false;
    if (p.number) return digitsOf(p.number) === phone;
    return !p.lid && !/@lid$/i.test(p.jid || p.waId) && digitsOf(p.waId) === phone;
  }) ?? null;
}

export function senderTitle(message: { senderName: string | null; senderId: string | null; senderPhone: string | null }, participants: GroupParticipant[]): string {
  const hit = findParticipant(message, participants);
  if (hit) {
    if (hit.name && usableName(hit.name)) return hit.name;
    if (hit.pushName && usableName(hit.pushName)) return `~${hit.pushName}`;
    if (hit.number) return formatPhone(hit.number);
    return hit.waId;
  }
  if (message.senderPhone) return formatPhone(message.senderPhone);
  if (message.senderName && usableName(message.senderName)) return message.senderName;
  return formatPhone(message.senderId || '') || (message.senderName && message.senderName !== '?' ? message.senderName : '群成员');
}

/** Replaces @123456789012345 with @Name / @+phone so mentions read like WhatsApp Web. */
export function formatMentions(
  text: string,
  participants: GroupParticipant[],
  phoneMap: Record<string, string> = {},
): string {
  if (!text) return text;
  return text.replace(/@(\d{7,16})/g, (raw, digits: string) => {
    const hit = findParticipant({ senderId: digits, senderPhone: null }, participants);
    if (hit) {
      const phone = hit.number || phoneMap[digits] || phoneMap[hit.lid ?? ''] || '';
      return `@${phone ? formatPhone(phone) : hit.name}`;
    }
    const mapped = phoneMap[digits];
    if (mapped) return `@${formatPhone(mapped)}`;
    return `@${formatPhone(digits)}`;
  });
}

export function regionLabel(waId: string, name = ''): string {
  const region = regionOf(waId) ?? null;
  return region?.name || name;
}
