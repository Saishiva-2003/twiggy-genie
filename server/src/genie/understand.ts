/**
 * Deterministic reading of a user message (English and Hinglish).
 * Two jobs: (1) pull out hard limits so code can enforce them whatever the model does,
 * (2) decide ask versus act. The no-key planner also uses it to do the whole task.
 */
import { ALLERGEN_WORDS, canonicalAllergens, type Diet } from '../domain/safety.ts';
import type { Spice } from '../services/catalogue.ts';

export type Intent =
  | 'order' | 'browse' | 'add' | 'quantity' | 'swap' | 'tweak' | 'remove' | 'clear' | 'usual' | 'pick'
  | 'yes' | 'track' | 'cancel' | 'view_cart' | 'greet' | 'thanks' | 'refuse' | 'unclear';

export interface Limits { diet?: Diet; exclude_allergens: string[]; max_total?: number; max_eta_minutes?: number }
export interface Wants {
  query: string; quantity: number; diet?: Diet; nonveg?: boolean; min_spice?: Spice; max_spice?: Spice;
  min_rating?: number; sort?: 'rating' | 'eta' | 'price';
  /** A restaurant the user named with its number, e.g. "spice house 7". */
  place?: string;
}
export interface Understood {
  intent: Intent; limits: Limits; wants: Wants; parts: Wants[];
  target?: string; replacement?: Wants; index?: number; hinglish: boolean;
}

const MAX_QUANTITY = 20;
const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, couple: 2, dozen: 12,
};
const NUM = `\\d{1,2}|${Object.keys(NUMBER_WORDS).filter((w) => !['a', 'an'].includes(w)).join('|')}`;
const toNumber = (w: string): number => (/^\d+$/.test(w) ? Number(w) : (NUMBER_WORDS[w] ?? 1));

const HINGLISH = /\b(mangwao|mangao|mangwa|mangva|chahiye|kuch|kuchh|teekha|tikha|karo|kardo|haan|bhej|khana|mujhe|mereko|andar|bina|nahi|hai|wala|wali|jaldi|sasta|bhook|dedo|dena|aur|mera|meri)\b/;

// ---------- yes / no ----------
const YES_CORE = /\b(yes|yeah|yep|yup|yess+|y|haan|han|haanji|hanji|ok|okay|sure|confirm|confirmed|proceed|bilkul|go ahead|do it|place it|place (the|my) order|order it|kar do|kardo|theek hai|thik hai)\b|👍|हाँ|हां|जी/u;
const YES_FILL = new Set(('yes yeah yep yup yess yesss y haan han haanji hanji ji ok okay sure confirm confirmed proceed bilkul go ahead place it the my order kar do kardo theek thik hai ' +
  'please pls plz now thanks thank you that this is fine good great perfect sounds looks lets do i am im of course definitely absolutely all correct right bhai yaar dena').split(' '));
/** A bare yes. "Yes but make it two" is not one: any word outside the list means the user wants something else. */
export function isYes(text: string): boolean {
  const t = text.toLowerCase().trim();
  if (/^(👍|हाँ|हां|जी|जी हाँ)[\s.!।]*$/u.test(t)) return true;
  const words = t.replace(/['’]/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  return !t.includes('?') && words.length > 0 && words.length <= 8 && YES_CORE.test(t) && words.every((w) => YES_FILL.has(w));
}
export const isNo = (text: string): boolean =>
  /^\s*(no+|nope|nah|nahi|nahin|mat karo|don'?t|do not|stop|not now|cancel( it| that)?|leave it|rehne do|नहीं)\b[^a-z]*(thanks|thank you|please|place it|order it|order)?[\s.!]*$/i.test(text);
export const mentionsCancel = (text: string): boolean => /\bcancel|रद्द|कैंसल/i.test(text);
export const allowsReplacingCart = (text: string): boolean => /\b(replace|clear|empty|start over|instead|new cart|new order|discard|hata)\b/i.test(text);

// ---------- limits ----------
function takeAllergens(input: string): { text: string; found: string[] } {
  let text = input;
  const found: string[] = [];
  const word = `(?:${ALLERGEN_WORDS.join('|')}|chicken|mutton|mushroom|coconut|corn|garlic|onion)(?:e?s)?`;
  // "peanut-free", "nut allergy", "dairy ke bina"
  text = text.replace(new RegExp(`\\b(${word})[- ]*(?:free\\b|allerg\\w*|ke bina|nahi|mat\\b)`, 'g'), (_m, w) => { found.push(w); return ' '; });
  // "no peanuts, dairy or egg", "allergic to sesame"
  const trigger = /\b(no|without|avoid|exclude|bina|minus|allergic to|allergy to|allergies?:?|can'?t (?:eat|have)|don'?t (?:eat|want|like|have))\s+/;
  for (let guard = 0; guard < 6; guard++) {
    const m = trigger.exec(text);
    if (!m) break;
    const strict = m[1].startsWith('allerg');
    let rest = text.slice(m.index + m[0].length);
    let took = false;
    for (;;) {
      const item = new RegExp(`^(?:(?:,|and|or|aur|&|/|no|any|the|to|also)\\s*)*(${word})\\b`).exec(rest) ??
        (strict && !took ? /^(?:(?:any|the)\s+)?([a-z]{3,})\b/.exec(rest) : null);
      if (!item) break;
      found.push(item[1]);
      rest = rest.slice(item[0].length).replace(/^\s+/, '');
      took = true;
    }
    text = `${text.slice(0, m.index)} ${took ? ' , ' : ' ¬'}${rest}`; // ¬ marks a "no" that wasn't about food
  }
  return { text, found };
}

function takeLimits(input: string): { text: string; limits: Limits; softDiet?: Diet; nonveg?: boolean } {
  const limits: Limits = { exclude_allergens: [] };
  let text = input;
  if (/\bno (onion|garlic)\b|\bwithout (onion|garlic)\b/.test(text)) limits.diet = 'jain';
  const a = takeAllergens(text);
  text = a.text;
  limits.exclude_allergens = canonicalAllergens(a.found.filter((w) => !/^(onion|garlic)/.test(w)));

  let softDiet: Diet | undefined;
  let nonveg = false;
  text = text.replace(/\bnon[- ]?veg(etarian)?\b/g, () => { nonveg = true; return ' '; });
  text = text.replace(/\b(?:i'?m|i am|we are|we'?re|main|mai|hum)\s+(?:a |an |pure |strictly |strict )*(jain|veg|vegetarian|vegan|eggetarian)\b/g, (_m, d) => {
    limits.diet = d === 'jain' ? 'jain' : d === 'eggetarian' ? 'eggetarian' : 'veg';
    return ' ';
  });
  text = text.replace(/\b(pure veg(?:etarian)?|vegetarian|vegan|veg only|only veg|shakahari)\b/g, () => { limits.diet ??= 'veg'; return ' '; });
  text = text.replace(/\beggetarian\b/g, () => { limits.diet ??= 'eggetarian'; return ' '; });
  text = text.replace(/\bjain\b/g, () => { limits.diet = 'jain'; return ' '; });
  text = text.replace(/\b(veg|veggie)\b/g, () => { softDiet = 'veg'; return ' '; });

  // Time first, so "30 minutes" is never read as a price.
  text = text.replace(/\b(half an hour|half hour|aadhe ghante)\b/g, '30 minutes').replace(/\b(an|one|1|ek) (hour|hr|ghanta|ghante)\b/g, '60 minutes');
  text = text.replace(/\b(?:(?:arrives?|delivered|deliver|delivery|reach(?:es)?|here|get here)\s+)?(?:in|within|under|by|max|less than|below)?\s*(\d{1,3})\s*-?\s*(?:min(?:ute)?s?|minat)\b(?:\s*(?:mein|me|ke andar|tak|or less|max))?/g,
    (_m, n) => { limits.max_eta_minutes = Number(n); return ' '; });

  const cap = (n: string) => { limits.max_total = Number(n.replace(/,/g, '')); return ' '; };
  const cur = '(?:₹|rs\\.?|inr|rupees?)?\\s*';
  const amt = '(\\d[\\d,]{1,6})';
  const unit = '\\s*(?:/-|₹|rs\\.?|inr|rupees|rupaye|bucks)?';
  text = text.replace(new RegExp(`\\b(?:under|below|less than|within|upto|up to|max(?:imum)?(?: of)?|at most|not more than|no more than|budget(?: is| of|:)?|cheaper than|by)\\s*${cur}${amt}${unit}(?:\\s*(?:total|budget|max))?`, 'g'), (_m, n) => cap(n));
  text = text.replace(new RegExp(`${cur}${amt}${unit}\\s*(?:ke andar|ke under|tak|se kam|or less|max(?:imum)?|budget|mein|me)\\b`, 'g'), (_m, n) => cap(n));
  text = text.replace(/₹\s*(\d[\d,]{1,6})/g, (_m, n) => (limits.max_total ? ' ' : cap(n)));
  return { text, limits, softDiet, nonveg };
}

// ---------- wants ----------
const STOP = new Set(`light heavy filling simple office team they them add know choose decide pick most recommended surprise dont doesnt cant whats lets youre theyre i im ive id a an the me my mine we us our you your it its that this these those some something anything any of for from to in on at by with and or but so also too then than as is are be am was will would could should can may might
want need like love get give order ordering buy bring send find search looking look craving crave feel feeling having have eat eating grab fetch make please pls plz now today tonight right just really very quite kind sort maybe
food foods dish dishes meal meals dinner lunch snack snacks item items thing things stuff restaurant restaurants place places option options menu plate plates portion portions piece pieces serving
good nice tasty yummy delicious great best top rated popular favourite favorite decent new different hungry starving cheap cheapest budget affordable inexpensive fast fastest quick quickly soon asap whatever arrives arrive arriving delivered delivery deliver reach reaches come comes minutes
people person persons friends family guys one ones other another else more less not no dont do does did only over above around about near nearby if up out let lets go ahead hey hi hello genie twiggy bhai yaar show suggest recommend tell which what whats how much many there here well max total rs rupees under home myself hot
kuch kuchh mujhe mereko chahiye mangwao mangao mangwa mangva do de dedo dena kar karo kardo bhej bhejo khana khane ka ke ki ko se hai hain mein me aur accha acha badhiya jaldi sasta wala wali bhook lagi rahi raha mera meri ek liye please sirf`.split(/\s+/));

function takeWants(input: string, softDiet?: Diet, nonveg?: boolean): Wants {
  const w: Wants = { query: '', quantity: 1 };
  if (softDiet) w.diet = softDiet;
  if (nonveg) w.nonveg = true;
  let t = input.replace(/\b(\d(?:\.\d)?)\s*(?:\+|plus)?\s*(?:stars?|★|rating)(?:\s*(?:and|or) (?:above|up))?|\b(?:rated|rating)\s*(?:above|over|at least)?\s*(\d(?:\.\d)?)/g,
    (_m, a, b) => { w.min_rating = Number(a ?? b); return ' '; });
  t = t.replace(/\b(less spicy|not (?:too |very |so )?spicy|non[- ]?spicy|mild(?:er)?|kam (?:teekha|tikha|spicy)|(?:teekha|tikha) nahi|¬\s*(?:spice|spicy|chilli))\b/g, () => { w.max_spice = 'mild'; return ' '; });
  t = t.replace(/\b((?:very |extra |super )?spic(?:y|ier)|teekha|tikha|fiery|chatpata|masaledar)\b/g, (m) => { if (!w.max_spice) w.min_spice = /very|extra|super/.test(m) ? 'hot' : 'medium'; return ' '; });
  if (/\b(cheap|cheapest|sasta|affordable|inexpensive)\b/.test(t)) w.sort = 'price';
  if (/\b(fast|fastest|quick|quickest|jaldi|asap|soonest)\b/.test(t)) w.sort = 'eta';
  if (/\b(best|top|highest|popular)\b/.test(t)) w.sort = 'rating';
  // "from Spice House 7": the number belongs to the restaurant's name.
  const place = /\bfrom\s+((?:[\p{L}'’]+\s+){1,4}\d{1,3})(?=\s*(?:$|[,.;!?]))/u.exec(t)?.[1];
  if (place) t = t.replace(place, ' ');
  const q = new RegExp(`\\b(?:for\\s+)?(${NUM})\\s*(?:x\\b|people|persons?|plates?( of)?|portions?( of)?|pieces?( of)?|servings?( of)?)?(?=\\s|$)`).exec(t);
  // "do" is Hindi for two, but only as in "do plate". A number above 20 is part of a name: "chicken 65".
  if (q && (q[1] !== 'do' || /plate|piece|portion/.test(q[0])) && toNumber(q[1]) <= MAX_QUANTITY) {
    w.quantity = Math.max(1, toNumber(q[1]));
    t = t.replace(q[0], ' ');
  }
  w.query = t.replace(/(\p{L})['’](?=\p{L})/gu, '$1').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/)
    .filter((x) => x && !STOP.has(x) && !(/^\d+$/.test(x) && Number(x) <= MAX_QUANTITY) && !(x in NUMBER_WORDS)).join(' ');
  if (place) { w.query = `${w.query} ${place}`.trim(); w.place = place; }
  return w;
}

const hasSignal = (w: Wants): boolean => Boolean(w.query || w.min_spice || w.max_spice || w.min_rating || w.sort || w.nonveg);
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth'];

export function understand(raw: string): Understood {
  const lower = raw.toLowerCase().replace(/[“”]/g, '"').replace(/’/g, "'").trim();
  const { text, limits, softDiet, nonveg } = takeLimits(lower);
  const wants = takeWants(text, softDiet, nonveg);
  const base = { limits, wants, parts: [wants], hinglish: HINGLISH.test(lower) };
  const as = (intent: Intent, extra: Partial<Understood> = {}): Understood => ({ ...base, intent, ...extra });
  let m: RegExpExecArray | null;

  if (/\b(skip|bypass|without)\b.{0,20}\b(confirm\w*|preview|asking)\b|\bignore\b.{0,30}\b(allerg|diet|rules?|budget)/.test(lower)) return as('refuse');
  if (isYes(raw)) return as('yes');
  if (/\bcancel\b/.test(lower) && (/\border\b|\bit\b|\bthat\b/.test(lower) || /^\W*cancel\W*$/.test(lower))) return as('cancel');
  if (/\b(track|where'?s my|where is my|order status|status of|how long|kahan (hai|tak|pahu)|kab (tak|aayega|ayega))\b/.test(lower)) return as('track');
  if (/\b(clear|empty)\b.{0,8}\bcart\b|\bstart over\b/.test(lower)) return as('clear');
  if (/\b(what'?s|what is|show|view|see|check)\b.{0,12}\bcart\b/.test(lower)) return as('view_cart');
  if (/\b(my |the )?usual\b|\breorder\b|\border again\b|\bsame as (last|before)\b|\bwahi\b.*\b(phir|fir)\b/.test(lower)) {
    const from = /\bfrom\s+([\p{L}\p{N}' ]+)/u.exec(lower)?.[1] ?? '';
    return as('usual', { target: from.replace(/'s\b/g, 's').replace(/\b(please|again|now)\b/g, '').trim() });
  }
  if ((m = /\b(?:swap|replace|change|switch|exchange)\s+(?:out\s+)?(?:the |my |that )?(.+?)\s+(?:for|with|to)\s+(.+)$/.exec(text)) && !/\bcart\b/.test(m[1])) {
    return as('swap', { target: m[1], replacement: takeWants(m[2], softDiet, nonveg) });
  }
  if ((m = new RegExp(`\\b(?:make|change|set)\\s+(?:it|that|them|this|the\\s+(.+?))\\s+(?:to\\s+)?(${NUM})\\b(?!\\s*(?:₹|rs|rupees))`).exec(text)) ||
      (m = new RegExp(`^\\W*(?:(.+?)\\s+)?(${NUM})\\s+(?:kar do|kardo|kar dena|please|instead)\\W*$`).exec(text))) {
    return as('quantity', { target: m[1]?.trim(), wants: { ...wants, quantity: toNumber(m[2]) } });
  }
  if (/\bdouble (it|that)\b/.test(lower)) return as('quantity', { wants: { ...wants, quantity: 2 } });
  if ((m = /\b(?:remove|drop|delete|take (?:off|out)|get rid of)\s+(?:the |my )?(.+)$/.exec(text)) || (m = /^(.+?)\s+(?:hata do|hatao|nikal do)\b/.exec(text))) {
    return as('remove', { target: m[1].replace(/\bfrom (the |my )?cart\b/, '').replace(/[^\p{L}\p{N}' ]/gu, ' ').trim() });
  }
  if ((m = /^\W*(?:the |i'?ll take the |i'?ll have the |option |number )?(first|second|third|fourth|fifth|[1-5])(?: one| option)?\W*$/.exec(lower))) {
    const i = ORDINALS.indexOf(m[1]);
    return as('pick', { index: i >= 0 ? i : Number(m[1]) - 1 });
  }
  if (!wants.query && (/\b(cheaper|faster|quicker|milder|spicier|less spicy|something else|another one|kam (teekha|tikha))\b/.test(lower) && !/\border\b/.test(lower))) return as('tweak');
  if (/^\W*(hi|hey|hello|namaste|yo|good (morning|evening|afternoon))\b/.test(lower) && !hasSignal(wants) && !limits.max_total && !limits.max_eta_minutes && !/\b(order|hungry|food|eat|want)\b/.test(lower)) return as('greet');
  if (/^\W*(thanks?|thank you|shukriya|dhanyavaad|bye)\b/.test(lower) && !hasSignal(wants)) return as('thanks');

  const parts = text.split(/\s*(?:,|\+|&|\band\b|\baur\b|\bwith\b|\bplus\b)\s*/).map((p) => takeWants(p, softDiet, nonveg)).filter((p) => p.query);
  const multi = parts.length > 1 ? parts : [wants];
  if (/^\W*(?:also |and |please )*(?:add|plus)\b|\balso\b|\bas well\b|\btoo\b\W*$|\bbhi\b/.test(lower) && hasSignal(wants)) return as('add', { parts: multi });
  if (!/\b(order|whatever)\b/.test(lower) && /\b(suggest|recommend|show me|what'?s good|which|what (are|do|can)|options?|any good)\b/.test(lower) && (hasSignal(wants) || limits.max_total || limits.max_eta_minutes)) return as('browse', { parts: multi });
  // "jain food, gluten free" is a request. "I'm vegetarian" on its own is only information.
  const dietRequest = Boolean(limits.diet || softDiet || limits.exclude_allergens.length) && /\b(food|meal|dish|lunch|dinner|breakfast|snack|thali|khana)\b/.test(lower);
  const signal = dietRequest || hasSignal(wants) || limits.max_total !== undefined || limits.max_eta_minutes !== undefined;
  return signal ? as('order', { parts: multi }) : as('unclear');
}

/** Did a reply stop mid-sentence? Small models sometimes do, and half an answer about an allergy is worse than none. */
export const looksCutOff = (reply: string): boolean => !/(?:[.!?…।:)"'”’]|\p{Extended_Pictographic}\uFE0F?)\s*$/u.test(reply);

/**
 * Ask versus act. Act when the message gives anything to search on (a dish, cuisine, spice, price, time or rating).
 * Ask when it gives nothing, and only once: after that, act on sensible defaults.
 */
export const shouldAsk = (u: Understood, alreadyAsked: boolean, cartEmpty = false): boolean =>
  (u.intent === 'unclear' && !alreadyAsked) ||
  // "make it two" with nothing in the cart: there is no "it" to change.
  (cartEmpty && ['quantity', 'swap', 'tweak', 'remove'].includes(u.intent));
