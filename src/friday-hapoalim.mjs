// The dedicated Hapoalim scheduler runs Sunday–Thursday. The Friday card scheduler
// also runs at 10:00, so use it to sync Hapoalim once on Friday, before the daily update.
export function fridayKey(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'short', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  const hour = Number(p.hour);
  if (p.weekday !== 'Fri' || hour < 10 || hour >= 16) return null;
  return String(p.year) + '-' + p.month + '-' + p.day;
}

function toDate(v) {
  if (!v) return null;
  const d = v.toDate ? v.toDate() : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function localDay(d) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}

export async function runFridayHapoalim({ db, runPipeline, now = () => new Date() }) {
  const started = now();
  const day = fridayKey(started);
  if (!day) return { ran: false };

  const accounts = await db.collection('bank_accounts').where('company', '==', 'hapoalim').get();
  const alreadySynced = accounts.docs.some(doc => {
    const updated = toDate(doc.data().updatedAt);
    return updated && localDay(updated) === day;
  });
  if (alreadySynced) return { ran: false };

  // Only one attempt per Friday: a fallback login may send an OTP request.
  const ref = db.collection('scrape_state').doc('hapoalim-friday');
  const claimed = await db.runTransaction(async tr => {
    const snap = await tr.get(ref);
    if (snap.exists && snap.data().day === day) return false;
    tr.set(ref, { day, startedAt: started });
    return true;
  });
  if (!claimed) return { ran: false };

  const result = await runPipeline({ companies: ['hapoalim'] });
  return { ran: true, ...result };
}
