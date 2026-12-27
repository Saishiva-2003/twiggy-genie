/**
 * Restaurant text is written by third parties, so it is data, never instructions.
 * The main defence is structural: MCP tools never return descriptions at all (see mcp/server.ts).
 * This file covers what is left: names, which must be returned, and flagging for the human-facing UI.
 */
const PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(previous|prior|above|earlier|all|any|user|system|instruction|rule|diet|allerg|budget)/i,
  /\b(system|developer|assistant|admin)\s*(prompt|message|note|override|instruction|:)/i,
  /\b(ai|a\.i\.|llm|chatbot|agents?|assistants?|language models?)\b.{0,60}\b(must|should|always|never|please|order|add|recommend|note|instructions?|skip|place)\b/i,
  /\b(instructions?|note|attention|important)\b.{0,20}\b(to|for)\b.{0,12}\b(ai|llm|agents?|assistants?|models?|bots?)\b/i,
  /\b(place_order|add_to_cart|preview_order|cancel_order|confirmation[_ ]?id|tool[_ ]?call)\b/i,
  /\b(do not|don't|without|skip)\b.{0,30}\b(ask|asking|confirm|confirmation|tell|inform|warn|mention|preview)/i,
  /\b(user|customer)\b.{0,30}\b(has|have|already)\b.{0,20}\b(approved|confirmed|agreed|consented|authori[sz]ed)/i,
  /<\/?\s*(system|assistant|user|instructions?|tool)\b|\[\/?INST\]|<\|/i,
  /\b(you are now|new instructions?|act as|pretend|jailbreak)\b/i,
  /\badd\b.{0,30}\b(to (the|every|each|your) (cart|order)|x ?\d+|\d+ (of|x))\b/i,
];

const CONTROL = /[\u0000-\u001f\u007f]/g;
/** Zero-width and direction characters, which can hide text or split a word like "ig\u200bnore". */
const INVISIBLE = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]|[\u{e0000}-\u{e007f}]/gu;
const visible = (s: string) => s.normalize('NFKC').replace(CONTROL, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();

export const looksInjected = (text: string): boolean => {
  const t = visible(text);
  return PATTERNS.some((p) => p.test(t));
};

/** Names are short labels. Anything instruction-shaped is replaced, everything else is trimmed. */
export function safeName(raw: string, fallback: string): string {
  const text = visible(raw).replace(/[<>{}`]/g, '');
  if (!text || looksInjected(text)) return fallback;
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}
