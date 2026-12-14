/**
 * Cross-match bank "דירקט" rows with the Isracard Direct card rows and ignore the duplicates.
 * Usage: node src/match-direct.mjs [--dry-run] [--since-days=400]
 */
import './config.mjs';
import { writeFileSync } from 'fs';
import { applyDirectMatches } from './direct-match.mjs';

const dryRun = process.argv.includes('--dry-run');
const sd = process.argv.find(a => a.startsWith('--since-days='));
const sinceDays = sd ? Number(sd.split('=')[1]) : 400;
const backupPath = (process.argv.find(a => a.startsWith('--backup=')) ?? '').split('=')[1];

const plan = await applyDirectMatches({
  sinceDays, dryRun,
  onBackup: async rows => { if (backupPath) writeFileSync(backupPath, JSON.stringify(rows, null, 2)); },
});
const day = iso => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
const short = r => day(r.date) + ' ' + r.chargedAmount + (r.ignored ? ' (already ignored)' : '');
console.log(JSON.stringify({
  dryRun,
  matches: plan.matches.map(m => short(m.bank) + ' <= ' + m.cards.map(c => day(c.date) + ' ' + c.description + ' ' + c.chargedAmount).join(' + ')),
  claimOnly: plan.claimOnly.map(m => short(m.bank)),
  unmatched: plan.unmatched.map(short),
}, null, 2));
