let LOCAL_BUCKET_KINDS = null;
try { ({ BUCKET_KINDS: LOCAL_BUCKET_KINDS } = await import('./local-config.mjs')); } catch {}

export const DEFAULT_BUCKET_KINDS = {
  // Savings — neutral severity (overrun = extra savings, not overspending)
  'חסכונות': 'savings',

  // Fixed — green while within budget even at 94%-99%
  'חשבונות': 'fixed',
  'הלוואות': 'fixed',
  'חינוך': 'fixed',
  'חוגים': 'fixed',
  'תרומות': 'fixed',
  'בידור': 'fixed',

  // Variable — measured against month pace, yellow at >=85%
  'אוכל': 'variable',
  'מסעדות': 'variable',
  'תחבורה': 'variable',
  'פייבוקס/ביט': 'variable',
  'בריאות': 'variable',

  // Episodic — periodic/occasional spending; no yellow at 85% mid-month, severity only on material overrun
  'שונות': 'episodic',
  'ביגוד': 'episodic',
  'חופשות': 'episodic',
};

function parseEnvBucketKinds(env = process.env) {
  const raw = env.BUCKET_KINDS_JSON;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return null;
}

export function getBucketKind(bucketName, { overrides = null, env = process.env } = {}) {
  const envMap = parseEnvBucketKinds(env);
  const kind =
    overrides?.[bucketName] ??
    envMap?.[bucketName] ??
    LOCAL_BUCKET_KINDS?.[bucketName] ??
    DEFAULT_BUCKET_KINDS[bucketName] ??
    'variable';
  return ['fixed', 'savings', 'variable', 'episodic'].includes(kind) ? kind : 'variable';
}

export const SEVERITY_META = {
  red:     { level: 'red',     emoji: '🔴', rank: 4, barColor: '#c62828', textColor: '#c62828' },
  orange:  { level: 'orange',  emoji: '🟠', rank: 3, barColor: '#ef6c00', textColor: '#e65100' },
  yellow:  { level: 'yellow',  emoji: '🟡', rank: 2, barColor: '#f9a825', textColor: '#f57f17' },
  green:   { level: 'green',   emoji: '🟢', rank: 1, barColor: '#43a047', textColor: '#2e7d32' },
  neutral: { level: 'neutral', emoji: '🔵', rank: 0, barColor: '#546e7a', textColor: '#455a64' },
};

/**
 * Shared severity classification used consistently by /status, transaction alerts, and the chart.
 *
 * Rules:
 * - savings: always neutral (extra savings is not an overspend).
 * - red:     (overPct >= 20 && over >= 300) || over >= 1000
 * - orange:  (overPct > 5 && over > 100) || over > 500
 * - yellow:  over > 0 (any smaller overrun) || (kind === 'variable' && pct >= 85)
 * - episodic: like fixed within budget (green even at 90%-99%); same overrun thresholds otherwise
 * - green:   everything else (including fixed categories at 94%-99% within budget)
 */
export function classifySeverity({ spent = 0, budget = 0, kind = 'variable' } = {}) {
  const s = Number(spent) || 0;
  const b = Number(budget) || 0;
  const over = Math.max(0, s - b);
  const remaining = b - s;
  const pct = b > 0 ? (s / b) * 100 : (s > 0 ? 100 : 0);
  const overPct = b > 0 ? (over / b) * 100 : (over > 0 ? 100 : 0);

  let level;
  if (kind === 'savings') {
    level = 'neutral';
  } else if ((overPct >= 20 && over >= 300) || over >= 1000) {
    level = 'red';
  } else if ((overPct > 5 && over > 100) || over > 500) {
    level = 'orange';
  } else if (over > 0 || (kind === 'variable' && pct >= 85)) {
    level = 'yellow';
  } else {
    level = 'green';
  }

  return {
    ...SEVERITY_META[level],
    spent: s,
    budget: b,
    over,
    remaining,
    pct,
    overPct,
    kind,
  };
}
