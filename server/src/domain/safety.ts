/**
 * Diet and allergen rules. This is the only place that decides whether a user may have a dish.
 * Every path (search, menu, cart, preview, placing, group orders) calls checkDish().
 * When the data is missing or contradicts itself, the answer is "no".
 */
export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type DietClass = 'veg' | 'egg' | 'nonveg';

export interface SafetyDish {
  name: string;
  diet_class: DietClass;
  jain: boolean;
  allergens: string[];
  allergens_known: boolean;
}
export interface SafetyRules {
  diets: Diet[];
  allergens: string[];
}
export interface Violation {
  code: 'ALLERGEN_CONFLICT' | 'ALLERGEN_INFO_MISSING' | 'DIET_CONFLICT';
  message: string;
  allergens?: string[];
}

/** canonical name -> words that mean it in a profile/dataset, and words that imply it in a dish name */
const ALLERGENS: Record<string, { aliases: string[]; implies?: RegExp }> = {
  peanut: {
    aliases: ['peanut', 'groundnut', 'moongphali', 'mungfali', 'arachis'],
    implies: /\b(peanuts?|groundnuts?|moongphali|mungfali|satay|chikki)\b/,
  },
  tree_nut: {
    aliases: ['tree nut', 'treenut', 'cashew', 'almond', 'walnut', 'pistachio', 'pista', 'hazelnut', 'kaju', 'badam', 'dry fruit'],
    implies: /\b(cashews?|kaju|almonds?|badam|walnuts?|pistachios?|pista|hazelnuts?|praline)\b/,
  },
  dairy: {
    aliases: ['dairy', 'milk', 'lactose', 'cheese', 'paneer', 'butter', 'ghee', 'curd', 'cream', 'yogurt', 'yoghurt', 'dahi'],
    implies: /\b(paneer|cheese|ghee|curd|dahi|yogh?urt|lassi|raita|kulfi|malai|rabri|makhani|mozzarella|milkshake|butter(?! ?(fruit|nut|fly)))\b/,
  },
  gluten: {
    aliases: ['gluten', 'wheat', 'maida', 'atta', 'barley', 'rye'],
    implies: /\b(naan|roti|chapati|paratha|parotta|kulcha|bhatura|bhature|pasta|pizza|burger|noodles|hakka|momos?|samosa|bread|bun|pav|sandwich)\b/,
  },
  egg: { aliases: ['egg', 'anda'], implies: /\b(eggs?|anda|omelette|omelet|mayonnaise)\b/ },
  soy: { aliases: ['soy', 'soya', 'tofu', 'soybean'], implies: /\b(soy|soya|tofu)\b/ },
  fish: { aliases: ['fish', 'machli'], implies: /\b(fish|pomfret|surmai|rohu|hilsa|salmon|tuna|bangda|macchi|machli)\b/ },
  shellfish: {
    aliases: ['shellfish', 'crustacean', 'prawn', 'shrimp', 'crab', 'lobster', 'mollusc', 'seafood'],
    implies: /\b(prawns?|shrimps?|crabs?|lobsters?|squid|calamari|jhinga)\b/,
  },
  sesame: { aliases: ['sesame', 'til', 'tahini'], implies: /\b(sesame|tahini|hummus|gajak)\b/ },
  mustard: { aliases: ['mustard', 'sarson', 'kasundi'], implies: /\b(mustard|kasundi|sarson)\b/ },
};
export const KNOWN_ALLERGENS = Object.keys(ALLERGENS);

const clean = (s: string) =>
  s.toLowerCase().replace(/[_\-/]+/g, ' ').replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
const singular = (s: string) => (s.length > 3 && s.endsWith('s') && !s.endsWith('ss') ? s.slice(0, -1) : s);

/** "Peanuts" -> [peanut]; "nuts" -> [peanut, tree_nut]; unknown words are kept, never dropped. */
export function canonicalAllergens(input: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of input) {
    const word = singular(clean(raw).replace(/\b(allergy|allergic|allergen|free|contains?)\b/g, '').trim());
    if (!word || ['none', 'no', 'nil', 'na', 'n a', 'null'].includes(word)) continue;
    if (word === 'nut') {
      out.add('peanut').add('tree_nut');
      continue;
    }
    // Longest alias first so "tree nut" is not read as "nut", and whole words so "eggplant" is not "egg".
    const hits = Object.entries(ALLERGENS)
      .filter(([, def]) => def.aliases.some((a) => new RegExp(`\\b${a}s?\\b`).test(word)))
      .map(([name]) => name);
    if (hits.length) hits.forEach((h) => out.add(h));
    else out.add(word.replace(/ /g, '_'));
  }
  return [...out].sort();
}

/** Allergens stated by the dish name itself, e.g. "Peanut Chaat" with an empty allergen list. */
export function impliedAllergens(name: string): string[] {
  // "peanut-free" / "eggless" / "no cheese" state an absence.
  const text = name.toLowerCase().replace(/\b(\w+)[ -]free\b/g, ' ').replace(/\b(?:no|without) \w+/g, ' ');
  return Object.entries(ALLERGENS).filter(([, d]) => d.implies?.test(text)).map(([k]) => k);
}

const MEAT = /\b(chicken|murgh|mutton|lamb|gosht|beef|pork|bacon|ham|pepperoni|salami|fish|pomfret|surmai|prawns?|shrimps?|crab|lobster|squid|jhinga|macchi|machli|hilsa|rohu|salmon|tuna)\b/;
const EGG = /\b(eggs?|anda|omelette|omelet)\b/;
const MOCK = /\b(veg|vegan|vegetarian|mock|soya|soy|plant|jackfruit|kathal)\b/;

/** Combine the dataset's flag with the dish name and allergens, and keep the strictest reading. */
export function classifyDiet(declared: DietClass, name: string, allergens: readonly string[]): DietClass {
  const n = name.toLowerCase();
  const mock = MOCK.test(n) && !/\bnon[ -]?veg/.test(n);
  if (declared === 'nonveg') return EGG.test(n) && !MEAT.test(n) ? 'egg' : 'nonveg';
  if (!mock && (MEAT.test(n) || allergens.includes('fish') || allergens.includes('shellfish'))) return 'nonveg';
  if (declared === 'egg' || allergens.includes('egg') || EGG.test(n)) return 'egg';
  return 'veg';
}

export function parseDiet(raw: string): Diet | null {
  const s = clean(raw).replace(/ /g, '');
  if (['veg', 'vegetarian', 'pureveg', 'vegan'].includes(s)) return 'veg';
  if (['jain', 'jainveg', 'jainfriendly'].includes(s)) return 'jain';
  if (['egg', 'eggetarian', 'eggitarian', 'ovo', 'vegegg'].includes(s)) return 'eggetarian';
  if (['nonveg', 'nonvegetarian', 'any', 'none', 'omnivore'].includes(s)) return 'nonveg';
  return null;
}

const dietAllows = (diet: Diet, d: SafetyDish): boolean => {
  switch (diet) {
    case 'nonveg': return true;
    case 'eggetarian': return d.diet_class !== 'nonveg';
    case 'veg': return d.diet_class === 'veg';
    case 'jain': return d.diet_class === 'veg' && d.jain;
  }
};

export function checkDish(dish: SafetyDish, rules: SafetyRules): Violation | null {
  const clash = rules.allergens.filter(
    (a) => dish.allergens.includes(a) || clean(dish.name).split(' ').map(singular).includes(a.replace(/_/g, ' ')),
  );
  if (clash.length) {
    return {
      code: 'ALLERGEN_CONFLICT',
      allergens: clash,
      message: `"${dish.name}" contains ${clash.join(', ').replace(/_/g, ' ')}, which this user must avoid.`,
    };
  }
  if (rules.allergens.length && !dish.allergens_known) {
    return {
      code: 'ALLERGEN_INFO_MISSING',
      message: `"${dish.name}" has no allergen information, so it can't be offered to a user with allergies.`,
    };
  }
  const broken = rules.diets.find((d) => !dietAllows(d, dish));
  if (broken) {
    const what = dish.diet_class === 'veg' ? 'not Jain-friendly' : dish.diet_class === 'egg' ? 'made with egg' : 'non-vegetarian';
    return { code: 'DIET_CONFLICT', message: `"${dish.name}" is ${what}, which breaks this user's ${broken} diet.` };
  }
  return null;
}

/** Words that name an allergen in ordinary speech. Longest first, for use in a regex alternation. */
export const ALLERGEN_WORDS = [...new Set(['nut', 'seafood', ...Object.values(ALLERGENS).flatMap((a) => a.aliases)])]
  .filter((w) => w !== 'til') // "til" is also Hinglish for "until"
  .sort((a, b) => b.length - a.length);
