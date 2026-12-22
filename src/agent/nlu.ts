/**
 * Deterministic natural-language understanding for the keyless Genie agent.
 *
 * Everything here is pure text -> structured intent parsing: no LLM, no I/O beyond reading the
 * static catalog. It is intentionally transparent and unit-testable, and it powers both the
 * `AGENT_MODE=deterministic` chat mode and the offline eval run.
 */
import { getCatalog } from '../core/catalog.js';
import type { Constraints } from './types.js';

export type { Constraints };

export interface QtyChange {
  mode: 'set' | 'add' | 'double';
  quantity?: number;
}

export interface ParsedMessage {
  raw: string;
  lower: string;
  orderId?: string;
  affirm: boolean;
  deny: boolean;
  qtyChange?: QtyChange;
  swap?: { from?: string; to?: string };
  removeDish?: { query?: string };
  clearCart: boolean;
  showCart: boolean;
  preview: boolean;
  track: boolean;
  cancelOrder: boolean;
  usual: boolean;
  history: boolean;
  greeting: boolean;
  help: boolean;
  thanks: boolean;
  pickIndex?: number;
  constraints: Constraints;
  vague: boolean;
  isModification: boolean;
}

export function normalizeText(raw: string): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, couple: 2,
};

function wordToNumber(word: string): number | null {
  const w = word.trim().toLowerCase();
  if (/^\d+$/.test(w)) return parseInt(w, 10);
  if (w in NUMBER_WORDS) return NUMBER_WORDS[w];
  return null;
}

const NUM_WORD_ALT = 'one|two|three|four|five|six|seven|eight|nine|ten';

// ---------------------------------------------------------------------------
// Yes / no / ordinal replies
// ---------------------------------------------------------------------------

const AFFIRM_PHRASES: RegExp[] = [
  /\bgo ahead\b/,
  /\bplace (?:it|the order|my order|this order|the order)\b/,
  /\b(?:do|book|order) it\b/,
  /\bsounds good\b/,
  /\bplease do\b/,
  /\b(?:kar|kar) do\b/,
  /\btheek hai\b|\bthik hai\b|\bthike\b/,
  /\bplace karo\b|\border karo\b|\bconfirm karo\b|\bbhej do\b|\bbhejo\b/,
  /\byes+\b/,
  /\bokie+\b/,
];

const AFFIRM_WORDS = new Set([
  'yes', 'yeah', 'yep', 'yup', 'ya', 'sure', 'ok', 'okay', 'okey', 'confirm', 'confirmed', 'haan', 'han', 'ha', 'haa',
  'ji', 'bilkul', 'zaroor', 'theek', 'thik', 'chal', 'chalo', 'karo', 'kardo', 'proceed', 'absolutely', 'definitely',
  'correct', 'right',
]);

export function detectAffirm(lower: string): boolean {
  const cleaned = lower.replace(/[^a-z0-9\s']/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return false;
  if (AFFIRM_PHRASES.some((re) => re.test(cleaned))) return true;
  const words = cleaned.split(' ');
  if (words.length <= 7 && words.some((w) => AFFIRM_WORDS.has(w))) return true;
  return false;
}

const DENY_WORDS = new Set(['no', 'nope', 'nah', 'nahi', 'nahin', 'naa', 'na', 'don\'t', 'dont', 'never', 'stop', 'mat', 'ruko']);
const DENY_PHRASES: RegExp[] = [
  /\bcancel (?:that|it|this)\b/,
  /\bnot now\b/,
  /\babhi nahi\b/,
  /\brehne do\b/,
  /\bdo not\b/,
  /\bdon'?t (?:place|order|do|want|add|confirm)\b/,
  /\bwait\b/,
  /\bchange (?:it|that|my mind|the order)\b/,
  /\bno,? thanks?\b/,
];

export function detectDeny(lower: string): boolean {
  const cleaned = lower.replace(/[^a-z0-9\s']/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return false;
  if (DENY_PHRASES.some((re) => re.test(cleaned))) return true;
  const words = cleaned.split(' ');
  if (words.length <= 8 && words.some((w) => DENY_WORDS.has(w))) return true;
  return false;
}

const ORDINALS: Record<string, number> = {
  first: 1, '1st': 1, pehla: 1, pehli: 1, second: 2, '2nd': 2, doosra: 2, dusra: 2, doosri: 2, third: 3, '3rd': 3,
  teesra: 3, tisra: 3, fourth: 4, '4th': 4, last: 99,
};

export function detectPickIndex(raw: string): number | undefined {
  const t = normalizeText(raw).replace(/[!?.]+$/g, '').trim();
  if (!t) return undefined;
  let m = t.match(/^(?:option|no\.?|number|#)?\s*([1-9])[).]?$/);
  if (m) return parseInt(m[1], 10);
  m = t.match(/^(?:the\s+)?(first|1st|second|2nd|third|3rd|fourth|4th|last|pehla|pehli|doosra|dusra|doosri|teesra|tisra)(?:\s+(?:one|option|restaurant|place))?(?:\s+please)?$/);
  if (m) return ORDINALS[m[1]];
  m = t.match(/\b(?:option|number|no\.?|#)\s*([1-9])\b/);
  if (m) return parseInt(m[1], 10);
  m = t.match(/\b(?:go with|i'?ll take|i will take|choose|pick|let'?s go with|lets go with|take)\s+(?:the\s+)?(first|1st|second|2nd|third|3rd|fourth|4th|last|option\s*([1-9])|[1-9])\b/);
  if (m) {
    const tok = m[1];
    const num = tok.match(/([1-9])$/);
    if (num) return parseInt(num[1], 10);
    return ORDINALS[tok];
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Modifications to the cart ("make it two", "swap X for Y", "remove the naan")
// ---------------------------------------------------------------------------

export function parseQtyChange(lower: string): QtyChange | undefined {
  const t = lower.replace(/[!?.]+$/g, '').trim();
  let m = t.match(new RegExp(`\\b(?:make|set|turn)\\s+(?:it|that|this|them)\\s+(?:to\\s+|into\\s+)?(\\d{1,2}|${NUM_WORD_ALT})(?:\\s+(?:plates?|portions?|bowls?|pieces?|pcs))?\\b`));
  if (m) {
    const n = wordToNumber(m[1]);
    if (n != null && n >= 1 && n <= 50) return { mode: 'set', quantity: n };
  }
  m = t.match(new RegExp(`\\b(?:set|change|update)\\s+(?:the\\s+)?(?:quantity|qty|count|number)\\s+(?:of\\s+[a-z ]+?\\s+)?(?:to\\s+)?(\\d{1,2})\\b`));
  if (m) {
    const n = wordToNumber(m[1]);
    if (n != null && n >= 1 && n <= 50) return { mode: 'set', quantity: n };
  }
  if (/\bdouble (?:it|that|the order|my order|the quantity|everything)\b/.test(t) || /^double\b/.test(t)) return { mode: 'double' };
  m = t.match(new RegExp(`^(?:please\\s+)?(?:i\\s+want\\s+|i'?d\\s+like\\s+|can i get\\s+|could i get\\s+|give me\\s+|add\\s+|just\\s+)?(one|1|\\d{1,2})\\s+more(?:\\s+(?:please|of (?:it|that|them|those|these)|plates?|portions?|pieces?))?$`));
  if (m) {
    const n = wordToNumber(m[1]);
    if (n != null && n >= 1 && n <= 50) return { mode: 'add', quantity: n };
  }
  if (/^(?:add\s+|give me\s+|i want\s+)?another(?: one| plate| portion| piece)?(?:\s+please)?$/.test(t)) return { mode: 'add', quantity: 1 };
  return undefined;
}

const FILLER_EDGE = /^(?:the|a|an|some|my|me|please|pls|of|for|to)\s+|\s+(?:please|pls|bhai|yaar)$/g;

function cleanPhrase(s: string | undefined): string | undefined {
  if (!s) return undefined;
  let out = s.trim().replace(FILLER_EDGE, '').replace(FILLER_EDGE, '').trim();
  out = out.replace(/\s+/g, ' ');
  return out || undefined;
}

export function parseSwap(lower: string): { from?: string; to?: string } | undefined {
  const t = lower.replace(/[!?.]+$/g, '').trim();
  const genericFrom = new Set(['it', 'that', 'this', 'them', 'my order', 'the order', 'order', 'the cart', 'cart', 'the item', 'this item', 'it all']);
  const finish = (from: string | undefined, to: string | undefined) => {
    let f = cleanPhrase(from);
    const toP = cleanPhrase(to);
    if (!toP) return undefined;
    if (f && genericFrom.has(f)) f = undefined;
    return { from: f, to: toP };
  };
  let m = t.match(/\b(?:swap|switch|change|replace|exchange)\s+(?:out\s+|away\s+)?(.+?)\s+(?:for|with|to)\s+(.+)$/);
  if (m) {
    const res = finish(m[1], m[2]);
    if (res) return res;
  }
  m = t.match(/\b(?:instead of|rather than)\s+(.+?)(?:,|;)?\s+(?:give me|get me|i(?:'d| would)? (?:like|want|prefer|take)|can i (?:get|have)|could i (?:get|have)|make it|i'?ll have|please give me|please get me)\s+(.+)$/);
  if (m) {
    const res = finish(m[1], m[2]);
    if (res) return res;
  }
  m = t.match(/\b(?:give me|get me|i(?:'d| would)? (?:like|want|prefer|take)|can i (?:get|have)|could i (?:get|have)|switch to|swap to|change to|make it)\s+(.+?)\s+instead of\s+(.+)$/);
  if (m) {
    const res = finish(m[2], m[1]);
    if (res) return res;
  }
  m = t.match(/\bmake (?:it|that)\s+(less spicy|less spice|milder|not so spicy|not spicy|spicier|more spicy|cheaper|a bit less spicy|a little less spicy)\b/);
  if (m) return { from: undefined, to: m[1] };
  m = t.match(/\b(?:can i |could i |please )?(?:get|have)\s+(?:it|that|this)\s+(less spicy|less spice|milder|spicier|more spicy|cheaper)\b/);
  if (m) return { from: undefined, to: m[1] };
  return undefined;
}

export function parseRemoveDish(lower: string): { query?: string } | undefined {
  const t = lower.replace(/[!?.]+$/g, '').trim();
  const m = t.match(/\b(?:remove|delete|take out|drop|hatao|hata do|nikaal do|nikal do)\s+(?:the\s+|my\s+|a\s+|an\s+)?(.+?)(?:\s+from (?:my |the )?cart)?(?:\s+please)?$/);
  if (!m) return undefined;
  const q = cleanPhrase(m[1]);
  if (!q || /^(?:it|that|this|them|those|these|everything|all|both|one)$/.test(q)) return { query: undefined };
  return { query: q };
}

// ---------------------------------------------------------------------------
// Constraints extraction
// ---------------------------------------------------------------------------

export const EXTRA_NOISE = new Set([
  'order', 'orders', 'ordering', 'get', 'give', 'bring', 'send', 'want', 'wanna', 'need', 'would', 'like', 'love', 'prefer', 'take',
  'have', 'having', 'eat', 'eating', 'craving', 'cravings', 'hungry', 'please', 'pls', 'plz', 'bhai', 'yaar', 'bro', 'me', 'i', 'im',
  'i\'m', 'id', 'i\'d', 'ill', 'i\'ll', 'we', 'us', 'our', 'my', 'mine', 'mera', 'mujhe', 'muje', 'ek', 'kuch', 'koi', 'sa', 'se', 'ka',
  'ki', 'ke', 'ko', 'mein', 'me', 'tak', 'chahiye', 'bhejo', 'karo', 'kar', 'do', 'de', 'dedo', 'dena', 'na', 'hi', 'toh', 'to', 'bhi',
  'khaana', 'khana', 'khao', 'kha', 'nashta', 'naashta', 'something', 'anything', 'someone', 'somewhere', 'some', 'any', 'a', 'an', 'the',
  'this', 'that', 'these', 'those', 'it', 'its', 'it\'s', 'and', 'or', 'but', 'with', 'without', 'for', 'from', 'at', 'in', 'on', 'of',
  'by', 'near', 'nearby', 'around', 'here', 'there', 'today', 'tonight', 'now', 'right', 'quick', 'quickly', 'fast', 'soon', 'good', 'nice',
  'tasty', 'yummy', 'best', 'top', 'great', 'decent', 'solid', 'amazing', 'awesome', 'delicious', 'office', 'home', 'work', 'party',
  'friends', 'family', 'colleagues', 'guests', 'guest', 'people', 'persons', 'adults', 'members', 'plates', 'plate', 'portions', 'portion',
  'bowls', 'bowl', 'servings', 'serving', 'pieces', 'piece', 'pcs', 'what', 'whatever', 'whatsoever', 'which', 'who', 'they', 'them', 'you',
  'your', 'recommend', 'recommends', 'recommended', 'recommendation', 'recommendations', 'suggestion', 'suggestions', 'suggest', 'suggests',
  'can', 'could', 'should', 'shall', 'will', 'just', 'also', 'too', 'only', 'more', 'extra', 'very', 'really', 'so', 'much', 'bit', 'little',
  'okay', 'ok', 'hey', 'hello', 'morning', 'afternoon', 'evening', 'night', 'food', 'foods', 'dish', 'dishes', 'item', 'items', 'thing',
  'things', 'options', 'option', 'choice', 'choices', 'kind', 'type', 'sort', 'budget', 'price', 'prices', 'rupees', 'rupee', 'rs', 'inr',
  'minutes', 'minute', 'mins', 'min', 'arrives', 'arrive', 'arriving', 'delivery', 'delivered', 'eta', 'within', 'under', 'below', 'less',
  'than', 'max', 'maximum', 'upto', 'up', 'cheap', 'affordable', 'keep', 'cart', 'cancel', 'wait', 'stop', 'never', 'mind', 'thanks', 'thank',
  'nothing', 'else', 'nope', 'nahi', 'nahin', 'not', 'dont', 'don\'t', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'couple', 'also', 'okay', 'again', 'time', 'times', 'out', 'all', 'itself', 'whatever', 'sure', 'yes', 'yeah', 'confirm', 'okey',
  'size', 'style', 'type', 'loads', 'lots', 'some', 'any', 'please', 'twiggy', 'genie', 'restaurant', 'restaurants', 'place', 'shop',
  'go', 'ahead', 'proceed', 'book', 'booking', 'sounds', 'sound', 'done', 'deal', 'perfect', 'fine', 'cool', 'replace', 'change', 'swap',
  'yes', 'yeah', 'yep', 'yup', 'sure', 'haan', 'han', 'bilkul', 'zaroor', 'theek', 'thik', 'chal', 'chalo', 'kardo', 'absolutely', 'definitely',
  'correct', 'proceed', 'right', 'pls', 'plz', 'ahead', 'it', 'lets', 'let', 's', 'us', 'lets', 'try', 'want', 'wanted', 'wanna',
]);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface RestRef {
  name: string;
  span: string;
}

const GENERIC_REST_FIRST = new Set([
  'the', 'a', 'an', 'my', 'this', 'that', 'here', 'there', 'it', 'them', 'me', 'us', 'your', 'our', 'some', 'any', 'something', 'anything',
  'home', 'office', 'work', 'table', 'menu', 'app', 'twiggy', 'genie', 'outside', 'somewhere', 'nearby', 'night', 'noon', 'least', 'most',
]);

const TRAILING_REST_STOP = new Set([
  'for', 'under', 'below', 'with', 'without', 'whatever', 'please', 'pls', 'and', 'that', 'which', 'less', 'in', 'on', 'near', 'me', 'my',
  'something', 'anything', 'today', 'tonight', 'now', 'only', 'open', 'closed', 'available', 'recommend', 'recommends', 'recommended',
  'suggest', 'suggests', 'from', 'at', 'to', 'of', 'the', 'a', 'an', 'order', 'orders', 'menu', 'ka', 'ki', 'ke', 'mein', 'tak', 'chahiye',
  'bhejo', 'karo', 'do', 'de', 'dedo', 'par', 'se', 'wala', 'wali', 'budget', 'spicy', 'mild', 'light', 'quick', 'fast', 'bhi', 'bhai', 'yaar',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'rupees', 'rs', 'inr', 'max', 'within', 'below', 'about', 'around',
]);

export function extractRestaurantRef(rawText: string): RestRef | null {
  const raw = String(rawText ?? '');
  const lower = normalizeText(raw);

  // 1. Explicit restaurant id (R001..R120)
  const idm = raw.match(/\bR\d{3}\b/i);
  if (idm) return { name: idm[0].toUpperCase(), span: idm[0] };

  // 2. Exact catalog restaurant name mentioned anywhere (handles lowercase input too)
  let best: RestRef | null = null;
  try {
    for (const r of getCatalog().restaurants) {
      const n = r.name.toLowerCase();
      const re = new RegExp(`(^|[^a-z0-9])${escapeRegExp(n)}($|[^a-z0-9])`);
      if (re.test(lower) && (!best || r.name.length > best.name.length)) best = { name: r.name, span: n };
    }
  } catch {
    /* catalog not available: ignore */
  }
  if (best) return best;

  // 3. Capitalised name after "from" / "at" in the original message
  const re = /\b(?:from|at)\s+(?:restaurant\s+)?((?:[A-Z0-9][A-Za-z0-9'&.-]*)(?:\s+(?:[A-Z0-9][A-Za-z0-9'&.-]*))*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const tokens = m[1].split(/\s+/).filter(Boolean);
    while (tokens.length > 0 && TRAILING_REST_STOP.has(tokens[tokens.length - 1].toLowerCase())) tokens.pop();
    if (tokens.length === 0) continue;
    const first = tokens[0].toLowerCase();
    if (GENERIC_REST_FIRST.has(first)) continue;
    if (tokens.every((t) => /^[\d:.,-]+$/.test(t) || /^\d{1,2}(?:am|pm)$/i.test(t))) continue;
    const phrase = tokens.join(' ');
    // Require a plausible name: multi-word, or contains a letter and is not a common English word in lowercase form
    if (tokens.length === 1 && !/^[A-Z][a-z]{2,}/.test(tokens[0]) && !/^R\d{3}$/i.test(tokens[0])) continue;
    return { name: phrase, span: phrase };
  }
  return null;
}

const ALLERGEN_WORD_RE = /\b(gluten|wheat|peanuts?|tree\s*nuts?|nuts?|almonds?|cashews?|walnuts?|soy(?:a)?(?:beans?)?|dairy|milk|cheese|paneer|butter|ghee|curd|yogh?urt|cream|eggs?|shellfish|prawns?|shrimp|crab|lactose)\b/gi;

const AVOID_PREFIX_RE = /\b(?:no|without|avoid|free of|free from|allergic to|allergy to|allergy from|can'?t have|cannot have|don'?t want|no added|skip|minus|sensitive to|intolerant to|not)\s+(?:any\s+)?(?:added\s+)?(?:extra\s+)?$/;
const AVOID_SUFFIX_RE = /^\s*(?:free\b|allergy\b|allergic\b|intolerance\b)/;

export function extractAvoidedAllergens(text: string): { allergens: string[]; matched: boolean } {
  const out: string[] = [];
  let matched = false;
  ALLERGEN_WORD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ALLERGEN_WORD_RE.exec(text)) !== null) {
    const word = m[1];
    const start = m.index;
    const beforeWhole = text.slice(0, start);
    const before = beforeWhole.slice(-48);
    const after = text.slice(start + word.length);
    const hyphenFree = /[-\s]$/.test(beforeWhole) && /^\s*free\b/.test(after);
    const isAvoid = AVOID_PREFIX_RE.test(before) || AVOID_SUFFIX_RE.test(after) || hyphenFree;
    if (!isAvoid) continue;
    matched = true;
    const w = word.toLowerCase().replace(/\s+/g, ' ');
    // "no nuts" / "nut free" means both tree nuts and peanuts
    if (/^nuts?$/.test(w)) {
      for (const a of ['tree_nut', 'peanut']) if (!out.includes(a)) out.push(a);
    } else if (/^tree\s*nuts?$/.test(w)) {
      if (!out.includes('tree_nut')) out.push('tree_nut');
    } else {
      // map allergen synonyms (milk->dairy, eggs->egg, prawns->shellfish, ...) but keep food words like paneer/butter as dairy
      const normalized = w === 'paneer' || w === 'butter' || w === 'ghee' || w === 'cheese' || w === 'curd' || w === 'cream' || w === 'milk' || /^yogh?urt$/.test(w)
        ? 'dairy'
        : w.replace(/s$/, '');
      if (!out.includes(normalized)) out.push(normalized);
    }
  }
  return { allergens: out, matched };
}

function stripAvoidedAllergenPhrases(clean: string): string {
  const allergen = '(?:gluten|wheat|peanuts?|tree\\s*nuts?|nuts?|almonds?|cashews?|walnuts?|soy(?:a)?(?:beans?)?|dairy|milk|cheese|paneer|butter|ghee|curd|yogh?urt|cream|eggs?|shellfish|prawns?|shrimp|crab|lactose)';
  let out = clean.replace(
    new RegExp(`\\b(?:can'?t have|cannot have|don'?t want|i am allergic to|i'?m allergic to|im allergic to|am allergic to|allergic to|allergy to|allergy from|sensitive to|intolerant to|free of|free from|free|no added|avoid|without|no|skip|minus)\\s+(?:any\\s+)?(?:added\\s+)?(?:extra\\s+)?(?:(?!and\\b|but\\b|under\\b|below\\b|with\\b|for\\b)[a-z]+\\s+){0,2}?${allergen}\\b`, 'g'),
    ' ',
  );
  out = out.replace(new RegExp(`\\b${allergen}[\\s-]?free\\b`, 'g'), ' ');
  return out;
}

const BUDGET_PATTERNS: RegExp[] = [
  /\b(?:under|below|less than|max(?:imum)?(?: price)?(?: of)?|within|upto|up to|budget(?: of| is|:)?|not more than|no more than|≤|<=)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})\b(?!\s*(?:min|mins|minutes|people|persons|km|kms|%|percent))/,
  /(?:₹|rs\.?|inr)\s*(\d{2,5})\b(?!\s*(?:min|mins|minutes))/,
  /\b(\d{3,5})\s*(?:rupees?|rupaye|rs\b|inr\b|ka budget|budget|ke andar|ke under|tak|mein|me)\b/,
  /\bfor\s+(?:₹|rs\.?|inr)?\s*(\d{3,5})\b(?!\s*(?:people|persons|adults|minutes|mins|km|kms))/,
];

export function extractBudget(text: string): number | null {
  for (const re of BUDGET_PATTERNS) {
    const m = text.match(re);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n >= 20 && n <= 100000) return n;
    }
  }
  return null;
}

function stripBudgetPhrases(clean: string): string {
  return clean
    .replace(/\b(?:under|below|less than|max(?:imum)?(?: price)?(?: of)?|within|upto|up to|budget(?: of| is|:)?|not more than|no more than|≤|<=)\s*(?:₹|rs\.?|inr)?\s*\d{2,5}\b/g, ' ')
    .replace(/(?:₹|rs\.?|inr)\s*\d{2,5}\b/g, ' ')
    .replace(/\b\d{3,5}\s*(?:rupees?|rupaye|rs|inr|ka budget|budget|ke andar|ke under|tak|mein|me)\b/g, ' ')
    .replace(/\bfor\s+(?:₹|rs\.?|inr)?\s*\d{3,5}\b/g, ' ');
}

const DIET_TEXT = 'non[-\\s]?veg(?:etarian)?|eggetarian|eggitarian|pure veg|veg only|vegetarian|vegan|veg|shakahari|saatvik|sattvic';
const CUISINE_RULES: Array<{ cuisine: string; re: RegExp }> = [
  { cuisine: 'South Indian', re: /\bsouth[-\s]?indian\b/g },
  { cuisine: 'Chinese', re: /\b(?:indo[-\s]?)?chinese\b/g },
  { cuisine: 'Biryani', re: /\bbiryanis?\b/g },
  { cuisine: 'Street Food', re: /\bstreet\s*food\b/g },
  { cuisine: 'Healthy', re: /\bhealthy\b/g },
  { cuisine: 'North Indian', re: /\bnorth[-\s]?indian\b/g },
  { cuisine: 'Seafood', re: /\bseafood\b/g },
];

const DESSERT_RE = /\b(?:desserts?|sweets?|mithai|meetha|something sweet|sweet dish|sweet tooth)\b/g;
const SNACK_RE = /\b(?:snacks?|starters?|appetizers?|appetisers?)\b/g;
const MAIN_RE = /\b(?:lunch|dinner|breakfast|meal|main course|mains?|khana|khaana|nashta|naashta|brunch)\b/g;
const MILD_RE = /\b(?:mild|milder|less spicy|less spice|not (?:too |very )?spicy|not spicy|low spice|no spice|non[-\s]?spicy|kam teekha)\b/g;
const SPICY_RE = /\b(?:extra spicy|very spicy|more spicy|spicier|super spicy|spicy|teekha|chatpata)\b/g;
const LIGHT_RE = /\b(?:light|lighter|low[-\s]?cal(?:orie)?|not heavy|halka|halki|healthy meal)\b/g;
const CHEAP_RE = /\b(?:cheap|cheapest|affordable|budget[-\s]?friendly|inexpensive|sasta|sasti|low price|lowest price)\b/g;
const RECOMMEND_RE = /\b(?:(?:whatever|what ever)\s+(?:they|you|the restaurant|the chef)\s+(?:recommend|recommends|recommended|suggest|suggests|think|thinks|say|says|like|likes|prefer)|what(?:ever)? you (?:recommend|suggest|like|think|feel)|chef'?s? (?:special|recommendation|choice|pick)|surprise me|your (?:choice|pick|recommendation|call|favourite|favorite)|dealer'?s choice|(?:anything|whatever)(?: good| nice| tasty| is fine| works)?|jo (?:accha|best|acha) (?:lage|ho|mile)|up to you)\b/g;

function removeAll(s: string, re: RegExp): string {
  re.lastIndex = 0;
  return s.replace(re, ' ');
}

export function parseConstraints(rawText: string): Constraints {
  const lower = normalizeText(rawText);
  const c: Constraints = { extraAllergens: [], signals: [] };
  const addSignal = (s: string): void => {
    if (!c.signals.includes(s)) c.signals.push(s);
  };
  // Work on a padded copy so word-boundary regexes behave at the edges.
  let clean = ` ${lower.replace(/(\d),(\d{3})\b/g, '$1$2')} `;

  // 1. Restaurant reference --------------------------------------------------
  const rest = extractRestaurantRef(rawText);
  if (rest) {
    c.restaurant = rest.name;
    addSignal('restaurant');
    const spanLower = rest.span.toLowerCase();
    const idx = clean.indexOf(spanLower);
    if (idx >= 0) {
      clean = `${clean.slice(0, idx)} ${clean.slice(idx + spanLower.length)}`;
    } else {
      clean = clean.replace(/\b(?:from|at)\s+(?:restaurant\s+)?[a-z0-9'&.-]+(?:\s+[a-z0-9'&.-]+){0,5}/, ' ');
    }
  }

  // 2. Avoided allergens -----------------------------------------------------
  const avoid = extractAvoidedAllergens(clean);
  if (avoid.allergens.length > 0) {
    c.extraAllergens = avoid.allergens;
    addSignal('allergens');
    clean = stripAvoidedAllergenPhrases(clean);
  }

  // 3. Diet mentions ---------------------------------------------------------
  const nonVegRe = new RegExp(`\\b(?:${DIET_TEXT})\\b`, 'g');
  if (/\bnon[-\s]?veg(?:etarian)?\b/.test(clean)) {
    clean = clean.replace(/\bnon[-\s]?veg(?:etarian)?\b/g, ' ');
    addSignal('diet');
  }
  if (/\bjain\b/.test(clean)) {
    c.jainOnly = true;
    addSignal('diet');
    clean = clean.replace(/\bjain\b/g, ' ');
  }
  if (/\b(?:pure veg|veg only|vegetarian|vegan|veg|shakahari|saatvik|sattvic)\b/.test(clean)) {
    c.vegOnly = true;
    addSignal('diet');
    clean = clean.replace(/\b(?:pure veg|veg only|vegetarian|vegan|veg|shakahari|saatvik|sattvic)\b/g, ' ');
  }
  clean = clean.replace(/\begg(?:e)?tarian\b/g, ' ');

  // 4. Cuisine & course ------------------------------------------------------
  for (const rule of CUISINE_RULES) {
    rule.re.lastIndex = 0;
    if (rule.re.test(clean)) {
      c.cuisine = rule.cuisine;
      addSignal('cuisine');
      rule.re.lastIndex = 0;
      clean = clean.replace(rule.re, ' ');
    }
  }
  if (DESSERT_RE.test(clean)) {
    DESSERT_RE.lastIndex = 0;
    c.course = 'dessert';
    addSignal('course');
    clean = clean.replace(DESSERT_RE, ' ');
  } else if (SNACK_RE.test(clean)) {
    SNACK_RE.lastIndex = 0;
    c.course = 'snack';
    addSignal('course');
    clean = clean.replace(SNACK_RE, ' ');
  } else if (MAIN_RE.test(clean)) {
    MAIN_RE.lastIndex = 0;
    c.course = 'main';
    addSignal('course');
    clean = clean.replace(MAIN_RE, ' ');
  }
  DESSERT_RE.lastIndex = 0;
  SNACK_RE.lastIndex = 0;
  MAIN_RE.lastIndex = 0;

  // 5. Spice -----------------------------------------------------------------
  MILD_RE.lastIndex = 0;
  SPICY_RE.lastIndex = 0;
  if (MILD_RE.test(clean)) {
    c.maxSpice = 2;
    addSignal('spice');
  } else if (SPICY_RE.test(clean)) {
    c.minSpice = 3;
    addSignal('spice');
  }
  MILD_RE.lastIndex = 0;
  SPICY_RE.lastIndex = 0;
  clean = clean.replace(MILD_RE, ' ').replace(SPICY_RE, ' ');

  // 6. Light / cheap / chef's choice ----------------------------------------
  LIGHT_RE.lastIndex = 0;
  if (LIGHT_RE.test(clean)) {
    c.light = true;
    addSignal('light');
    LIGHT_RE.lastIndex = 0;
    clean = clean.replace(LIGHT_RE, ' ');
  }
  CHEAP_RE.lastIndex = 0;
  if (CHEAP_RE.test(clean)) {
    c.cheap = true;
    addSignal('cheap');
    CHEAP_RE.lastIndex = 0;
    clean = clean.replace(CHEAP_RE, ' ');
  }
  RECOMMEND_RE.lastIndex = 0;
  if (RECOMMEND_RE.test(clean)) {
    c.recommend = true;
    addSignal('recommend');
    RECOMMEND_RE.lastIndex = 0;
    clean = clean.replace(RECOMMEND_RE, ' ');
  }

  // 7. Budget ----------------------------------------------------------------
  const budget = extractBudget(clean);
  if (budget != null) {
    c.maxPrice = budget;
    addSignal('budget');
    clean = stripBudgetPhrases(clean);
  }

  // 8. ETA -------------------------------------------------------------------
  const etaM = clean.match(/\b(\d{1,3})\s*(?:min|mins|minutes)\b/);
  if (etaM) {
    const n = parseInt(etaM[1], 10);
    if (Number.isFinite(n) && n >= 5 && n <= 240) {
      c.maxEta = n;
      addSignal('eta');
    }
    clean = clean.replace(/\b\d{1,3}\s*(?:min|mins|minutes)\b/g, ' ');
  }
  clean = clean.replace(/\b(?:arrives?|arriving|delivered|delivery|eta)\b/g, ' ');

  // 9. Quantity --------------------------------------------------------------
  let qty: number | null = null;
  const tryQty = (re: RegExp): void => {
    if (qty != null) return;
    const m = clean.match(re);
    if (!m) return;
    const rawNum = (m[1] ?? '').toString().replace(/^a couple.*$/i, 'couple');
    const n = wordToNumber(rawNum);
    if (n != null && n >= 1 && n <= 50) {
      qty = n;
      clean = clean.replace(m[0], ' ');
    }
  };
  tryQty(new RegExp(`\\b(?:order|get|add|want|need|bring|send|bhejo|chahiye|have|give me|grab|pack)\\s+(?:me\\s+)?(\\d{1,3}|${NUM_WORD_ALT})\\s+(?:more\\s+)?(?=[a-z])`));
  tryQty(new RegExp(`\\b(\\d{1,3}|${NUM_WORD_ALT})\\s+(?:plates?|portions?|bowls?|servings?|pieces?|pcs|glasses?|cups?|boxes?|packs?)\\b`));
  tryQty(/\b(\d{1,2})\s*(?:x|×)\s+(?=[a-z])/);
  tryQty(new RegExp(`\\bserves?\\s+(\\d{1,2}|${NUM_WORD_ALT})\\b`));
  tryQty(new RegExp(`\\bfor\\s+(two|three|four|five|six|seven|eight|nine|ten|a couple(?: of)?)(?:\\s+(?:people|persons|adults|of us|guests|friends|colleagues|members))?\\b`));
  tryQty(/\bfor\s+(\d{1,2})\s+(?:people|persons|adults|of us|guests|friends|colleagues|members)\b/);
  if (qty != null) {
    c.quantity = qty;
    if (qty > 1) addSignal('quantity');
    // Remove stray "for two people" / plates wording even when a different pattern matched.
    clean = clean
      .replace(new RegExp(`\\bfor\\s+(?:two|three|four|five|six|seven|eight|nine|ten|a couple(?: of)?)(?:\\s+(?:people|persons|adults|of us|guests|friends|colleagues|members))?\\b`, 'g'), ' ')
      .replace(/\bfor\s+\d{1,2}\s+(?:people|persons|adults|of us|guests|friends|colleagues|members)\b/g, ' ');
  }

  // 10. Dish / craving query -------------------------------------------------
  let q = clean.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  // Extra multi-word filler phrases
  q = q
    .replace(/\b(?:i am|i'?m|im|we are|we'?re)\b/g, ' ')
    .replace(/\b(?:would like|i'?d like|i want|i need|can i get|could i get|can you get|could you get|please get|please order|for me|for us)\b/g, ' ')
    .replace(/\b(?:order me|get me|give me|bring me|send me)\b/g, ' ')
    .replace(/\b(?:that|which|it)\b/g, ' ');
  const tokens = q
    .split(' ')
    .map((w) => w.trim())
    .filter((w) => w.length > 1 && !/^\d+$/.test(w) && !EXTRA_NOISE.has(w))
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
  const unique: string[] = [];
  for (const t of tokens) if (!unique.includes(t)) unique.push(t);
  if (unique.length > 0) {
    c.query = unique.join(' ');
    addSignal('query');
  }

  // keep the linter honest about unused regexes
  void nonVegRe;
  void removeAll;
  return c;
}

// ---------------------------------------------------------------------------
// Full message parse
// ---------------------------------------------------------------------------

export function parseMessage(rawText: string): ParsedMessage {
  const raw = String(rawText ?? '');
  const lower = normalizeText(raw).replace(/(\d),(\d{3})\b/g, '$1$2');
  const orderId = (raw.match(/\bTWG-[A-Z0-9]{4,10}\b/i) ?? [])[0]?.toUpperCase();

  const clearCart =
    (/\bcart\b/.test(lower) && /\b(?:clear|empty|reset|khali|khaali|remove all|delete all|wipe)\b/.test(lower)) ||
    /^(?:please\s+)?(?:clear|empty|reset)(?:\s+(?:it|everything|all|this|my cart|the cart))?$/.test(lower) ||
    /\bcart (?:ko )?(?:clear|khali|khaali)\b/.test(lower);

  const qtyChange = parseQtyChange(lower);
  const swap = parseSwap(lower);
  const removeDish = clearCart ? undefined : parseRemoveDish(lower);

  const showCart =
    !clearCart &&
    /\bcart\b/.test(lower) &&
    (/\b(?:show|view|see|check|what'?s|what is|whats|display|dikhao|dekh|dekhna|kya|open|summary)\b/.test(lower) || /^(?:my |the )?cart$/.test(lower));

  const usual =
    !clearCart &&
    (/\b(?:my|the)\s+usual\b/.test(lower) ||
      /\busual\s+(?:order|please|wala|wali)\b/.test(lower) ||
      /^usual$/.test(lower) ||
      /\border\s+(?:the\s+|my\s+)?same\b/.test(lower) ||
      /\bsame as last time\b/.test(lower) ||
      /\brepeat\s+(?:my\s+|the\s+)?(?:last|usual|previous|last time'?s)\b/.test(lower) ||
      /\border\s+(?:my\s+|the\s+)?last order\s+again\b/.test(lower) ||
      /\bmera\s+usual\b/.test(lower));

  const history = !usual && (/\b(?:my|past|previous|recent|last)\s+orders?\b/.test(lower) || /\border history\b/.test(lower));

  const track =
    /\b(?:track|tracking|where(?:'s| is|s) (?:my |the )?(?:order|food|delivery|it)|order status|status of (?:my |the )?order|delivery status|order kahan|kahan hai|kaha hai|kahan h|how long (?:until|till|for)|when will (?:it|my order|the order|the food|food) (?:arrive|come|be delivered|reach))\b/.test(lower) ||
    /^track\b/.test(lower);

  const cancelOrder =
    !clearCart &&
    /\bcancel\b/.test(lower) &&
    (/\border\b/.test(lower) || Boolean(orderId) || /\bcancel (?:my|the) (?:food|delivery|it|twiggy)\b/.test(lower)) &&
    !/\bcancel (?:that|it|this)$/.test(lower);

  const pickIndex = detectPickIndex(raw);

  const greeting =
    /^(?:hi+|hey+|hello+|helo+|namaste|namaskar|namaskaar|hola|yo|hiya|good (?:morning|afternoon|evening)|hey there|hello there|hi there|namaste ji)(?:[\s,!.]*(?:genie|there|ji|twiggy|bot|assistant))*[\s!.,]*$/.test(lower) ||
    (/^(?:hi|hey|hello|namaste|namaskar)\b/.test(lower) && lower.split(/\s+/).length <= 3 && !qtyChange && !swap && !removeDish);

  const help =
    !greeting &&
    (/\b(?:help|what can you do|how do (?:i|you) (?:order|use|work|do this)|how does (?:this|it) work|commands|features|what are you|who are you|kaise (?:order|kare|use))\b/.test(lower) || /^help$/.test(lower));

  const thanks = /^(?:thanks|thank you|thank u|thx|ty|dhanyavad|dhanyawad|shukriya|great thanks|ok thanks|okay thanks|thanks a lot|thank you so much|awesome thanks|cool thanks)\b/.test(lower);

  const preview =
    !usual &&
    /\b(?:preview(?: my order| the order| order)?|checkout|check out|review (?:my |the )?order|order summary|show (?:me )?(?:the )?(?:preview|order summary|summary))\b/.test(lower);

  const affirm = qtyChange || swap || removeDish || clearCart ? false : detectAffirm(lower);
  const deny = detectDeny(lower);
  const constraints = parseConstraints(raw);
  const vague = constraints.signals.length === 0;
  const isModification = Boolean(qtyChange || swap || removeDish || clearCart);

  return {
    raw,
    lower,
    orderId,
    affirm: affirm && !clearCart && !showCart && !preview,
    deny,
    qtyChange,
    swap,
    removeDish,
    clearCart,
    showCart: showCart && !preview,
    preview,
    track: track && !showCart,
    cancelOrder,
    usual,
    history,
    greeting,
    help,
    thanks,
    pickIndex,
    constraints,
    vague,
    isModification,
  };
}

/** True when the message is a bare "yes" (no modification / new request attached). */
export function isPureAffirmative(rawText: string): boolean {
  const p = parseMessage(rawText);
  if (p.isModification || p.clearCart) return false;
  if (p.constraints.signals.length > 0) return false;
  if (p.cancelOrder || p.track || p.showCart || p.preview || p.usual || p.history) return false;
  return p.affirm && !p.deny;
}

/** Compact human-readable summary of parsed constraints (debug / logs). */
export function describeConstraints(c: Constraints): string {
  const parts: string[] = [];
  if (c.restaurant) parts.push(`restaurant=${c.restaurant}`);
  if (c.query) parts.push(`query=${c.query}`);
  if (c.cuisine) parts.push(`cuisine=${c.cuisine}`);
  if (c.course) parts.push(`course=${c.course}`);
  if (c.maxPrice != null) parts.push(`maxPrice=${c.maxPrice}`);
  if (c.minSpice != null) parts.push(`minSpice=${c.minSpice}`);
  if (c.maxSpice != null) parts.push(`maxSpice=${c.maxSpice}`);
  if (c.maxEta != null) parts.push(`maxEta=${c.maxEta}`);
  if (c.quantity != null) parts.push(`qty=${c.quantity}`);
  if (c.light) parts.push('light');
  if (c.cheap) parts.push('cheap');
  if (c.recommend) parts.push('recommend');
  if (c.extraAllergens.length) parts.push(`avoid=${c.extraAllergens.join('+')}`);
  if (c.vegOnly) parts.push('vegOnly');
  if (c.jainOnly) parts.push('jainOnly');
  return parts.join(', ') || 'vague';
}
