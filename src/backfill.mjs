/**
 * Backfill transactions from a specific month.
 *
 * Usage:
 *   node src/backfill.mjs --month=2026-03
 *   node src/backfill.mjs --month=2026-03 --companies=isracard,max
 *   node src/backfill.mjs --month=2026-06 --companies=isracard,max --no-notify --until=2026-09-20
 *
 * Fetches all transactions from the first of the given month onwards.
 * Dedup is handled automatically — already-saved transactions are skipped.
 * --no-notify saves new rows without Telegram messages or project alerts.
 * --until=YYYY-MM-DD skips scraped rows dated after that day, so a historical
 * backfill does not silently insert current charges that the daily run should announce.
 * Hapoalim requires a valid session in Firestore; run scrape-hapoalim-local.mjs first if needed.
 */
import { runPipeline } from './pipeline.mjs';

const monthArg = process.argv.find(a => a.startsWith('--month='))?.split('=')[1];
const companiesArg = process.argv.find(a => a.startsWith('--companies='))?.split('=')[1];
const untilArg = process.argv.find(a => a.startsWith('--until='))?.split('=')[1];
const noNotify = process.argv.includes('--no-notify');

if (!monthArg || !/^\d{4}-\d{2}$/.test(monthArg)) {
  console.error('Usage: node src/backfill.mjs --month=YYYY-MM [--companies=isracard,max,hapoalim] [--no-notify] [--until=YYYY-MM-DD]');
  process.exit(1);
}
if (untilArg && !/^\d{4}-\d{2}-\d{2}$/.test(untilArg)) {
  console.error('--until must be YYYY-MM-DD');
  process.exit(1);
}

const startDate = new Date(monthArg + '-02'); // +02 avoids timezone-midnight issues
const companies = companiesArg ? companiesArg.split(',') : undefined;
const untilDate = untilArg ? new Date(untilArg + 'T23:59:59+03:00') : undefined;

console.log('[backfill] Fetching from ' + startDate.toISOString().slice(0, 10) + (companies ? ' (' + companies.join(', ') + ')' : ' (all scrapers)') + (noNotify ? ' notify=off' : '') + (untilArg ? ' until=' + untilArg : '') + '...');

const { totalNew, errors } = await runPipeline({ startDate, companies, notify: !noNotify, untilDate });
console.log('[backfill] Done — ' + totalNew + ' new transactions.');
if (errors.length) {
  console.error('[backfill] Errors:\n' + errors.join('\n'));
  process.exit(1);
}
process.exit(0);
