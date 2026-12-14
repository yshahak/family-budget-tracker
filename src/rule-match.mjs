// Pure helpers for rule matching — kept free of imports so tests can load them without env/Firestore.

// Pick the rule whose pattern is the longest substring match of the text, so a specific rule such as
// "דירקט- מצטבר" always beats a shorter generic one such as "דירקט" regardless of Firestore order.
export function pickRule(rules, searchText) {
  let best = null;
  for (const rule of rules) {
    const pattern = (rule.pattern ?? '').toLowerCase();
    if (!pattern || !searchText.includes(pattern)) continue;
    if (!best || pattern.length > best.pattern.length) best = { rule, pattern };
  }
  return best?.rule ?? null;
}

// Bank-feed descriptions that are labels for a *kind* of charge rather than a merchant. Learning a rule
// from them (e.g. via Gemini) poisons every later row of that kind, so never save one.
const GENERIC_DESCRIPTIONS = [
  /^דירקט/,            // Isracard Direct debit-card purchases as aggregated by the bank
  /^הוראת[- ]?קבע/,
  /^הו"ק/,
  /^משיכת מזומן/,
  /^ני"ע/,
];
const MIN_RULE_PATTERN_LENGTH = 4;

export function isGenericDescription(description) {
  const d = (description ?? '').trim();
  if (d.length < MIN_RULE_PATTERN_LENGTH) return true;
  return GENERIC_DESCRIPTIONS.some(re => re.test(d));
}

// Bank-side line for a purchase made with the Isracard Direct debit card.
export function isDirectDescription(description) {
  return /^דירקט/.test((description ?? '').trim());
}
