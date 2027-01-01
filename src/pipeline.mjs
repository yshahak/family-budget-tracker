import { scrapeAll } from './scraper.mjs';
import { filterNew, purgeStalePending, carryPurgedDecisions, saveTxn, updateTelegramMessageId, updateCategoryAuto, isUserCategorized } from './dedup.mjs';
import { categorize } from './categorizer.mjs';
import { sendTransaction, updateMessageText, getBot } from './notifier.mjs';
import { getMonthlyBudgetInfo, txnMonthOf } from './budget.mjs';
import { logger } from './logger.mjs';
import { applyDirectMatches } from './direct-match.mjs';
import { saveBankBalances, transactionResults } from './accounts.mjs';
import { maybePushTransfersRecommendation } from './transfers.mjs';
import { checkProjectOverPlanAlerts } from './projects.mjs';
import { TELEGRAM_CHAT_ID } from './config.mjs';
import { getDb } from './firestore.mjs';
import { createStandingOrderCategorizer, repairPendingStandingOrders } from './standing-order-category.mjs';

const DEFAULT_LOOKBACK_DAYS = 30;
const MAX_CATCHUP_DAYS = 180;

function daysAgo(days, from = new Date()) {
  const d = new Date(from);
  d.setDate(d.getDate() - days);
  return d;
}

function profileGroup(profile) {
  return String(profile).split('/')[0];
}

// If a card login has not succeeded for longer than the normal lookback, start far enough
// back to recover the gap. Cap the extension so a retired card cannot pull history forever.
export function catchUpStartDate(logs, { now = new Date() } = {}) {
  const normal = daysAgo(DEFAULT_LOOKBACK_DAYS, now);
  const owners = new Set();
  for (const log of logs) {
    for (const p of log.profiles || []) {
      const text = String(p);
      if (text.includes('/12-')) continue;
      owners.add(profileGroup(text));
    }
  }
  let earliest = null;
  for (const owner of owners) {
    let last = null;
    for (const log of logs) {
      const hit = (log.profiles || []).some(p => profileGroup(p) === owner && !String(p).includes('/12-'));
      if (!hit) continue;
      const raw = log.createdAt;
      const t = raw ? new Date(raw) : null;
      if (!t || Number.isNaN(+t)) continue;
      if (!last || t > last) last = t;
    }
    if (!last) continue;
    const ageDays = (now - last) / 86400000;
    if (ageDays > DEFAULT_LOOKBACK_DAYS + 2) {
      const start = new Date(last);
      start.setDate(start.getDate() - 3);
      if (!earliest || start < earliest) earliest = start;
    }
  }
  if (!earliest) return normal;
  const cap = daysAgo(MAX_CATCHUP_DAYS, now);
  if (earliest < cap) earliest = cap;
  return earliest < normal ? earliest : normal;
}

async function loadRecentScrapeLogs() {
  const { getDb } = await import('./firestore.mjs');
  const since = daysAgo(MAX_CATCHUP_DAYS + 5);
  const snap = await getDb().collection('scrape_logs').where('createdAt', '>=', since).get();
  return snap.docs.map(d => {
    const data = d.data();
    const created = data.createdAt?.toDate ? data.createdAt.toDate() : data.createdAt;
    return { ...data, createdAt: created };
  });
}

export async function runPipeline({ companies, startDate: startDateOverride, notify = true, untilDate } = {}) {
  let startDate = startDateOverride ?? null;
  let catchUp = false;
  if (!startDate) {
    startDate = daysAgo(DEFAULT_LOOKBACK_DAYS);
    try {
      const logs = await loadRecentScrapeLogs();
      const extended = catchUpStartDate(logs);
      if (extended < startDate) {
        startDate = extended;
        catchUp = true;
        logger.info('[pipeline] Extended lookback after a scrape gap', { startDate: startDate.toISOString().slice(0, 10) });
      }
    } catch (err) {
      logger.error('[pipeline] Catch-up lookback check failed: ' + err.message, { error: err.message });
    }
  }
  logger.info('[pipeline] Start date', { startDate: startDate.toISOString().slice(0, 10) });

  const { results: accounts, errors: scrapeErrors, engines } = await scrapeAll(startDate, { companies });

  // Bank balances -> dedicated bank_accounts collection (never budget_transactions). Never fails the pipeline.
  try {
    const saved = await saveBankBalances(accounts);
    if (saved.length) logger.info('[pipeline] Saved bank balances', { accounts: saved.map(b => b.id) });
  } catch (err) {
    logger.error('[pipeline] Saving bank balances failed: ' + err.message, { error: err.message });
  }
  // Automatic transfers push after a bank scrape: sends the action-first recommendation only when there is
  // something to do, deduped by action signature for 7 days. Never fails the pipeline.
  try {
    const bankScraped = (accounts ?? []).some(r => r.company === 'mizrahi' || r.company === 'leumi' || r.company === 'hapoalim');
    if (bankScraped && notify) {
      const res = await maybePushTransfersRecommendation({
        send: t => getBot().sendMessage(TELEGRAM_CHAT_ID, t, { parse_mode: 'HTML' }),
      });
      if (res.pushed) logger.info('[pipeline] Transfers recommendation pushed', { signature: res.signature });
    }
  } catch (err) {
    logger.error('[pipeline] Transfers push failed: ' + err.message, { error: err.message });
  }
  let totalNew = 0;
  let totalFound = 0;
  let totalPendingResolved = 0;
  const profiles = [];
  const errors = [...scrapeErrors];

  for (const { owner, company, accountNumber, txns } of transactionResults(accounts)) {
    profiles.push(`${owner}/${accountNumber}`);
    totalFound += txns.length;

    let newTxns, pendingResolved, resolved;
    let purgedPending = [];
    try {
      ({ newTxns, pendingResolved, resolved } = await filterNew(txns, accountNumber, owner));
    } catch (err) {
      const msg = `filterNew failed for ${owner}/${accountNumber}: ${err.message}`;
      logger.error(msg, { owner, accountNumber, error: err.message });
      errors.push(msg);
      continue;
    }

    if (company === 'hapoalim') {
      try {
        const purged = await purgeStalePending(txns, accountNumber, owner, startDate);
        purgedPending = purged;
        if (purged.length) logger.info(`[pipeline] ${owner}/${accountNumber}: purged ${purged.length} stale pending`, { purged: purged.map(({ data, ...rest }) => rest) });
      } catch (err) {
        logger.error(`purgeStalePending failed for ${owner}/${accountNumber}: ${err.message}`, { error: err.message });
      }
    }

    newTxns = newTxns.filter(t => t.chargedAmount !== 0);
    if (untilDate) {
      const until = new Date(untilDate);
      newTxns = newTxns.filter(t => new Date(t.date) <= until);
    }
    if (purgedPending.length) {
      const carried = carryPurgedDecisions(purgedPending, newTxns);
      if (carried.length) logger.info(`[pipeline] ${owner}/${accountNumber}: carried user decisions from purged pending`, { carried });
    }
    totalPendingResolved += pendingResolved;
    const standingOrderCategory = createStandingOrderCategorizer({ company, accountNumber, owner, getDb });
    const categorizeTxn = async txn => {
      try {
        const known = await standingOrderCategory(txn);
        if (known) return known;
      } catch (err) {
        logger.error('Standing-order category lookup failed: ' + err.message, { id: txn._id ?? null });
      }
      return categorize(txn.description, txn.memo);
    };
    if (company === 'hapoalim') {
      try {
        const changed = await repairPendingStandingOrders({ db: getDb(), accountNumber, owner, lookup: standingOrderCategory });
        if (changed) logger.info('[pipeline] Corrected pending standing-order categories', { changed });
      } catch (err) {
        logger.error('Correcting pending standing-order categories failed: ' + err.message);
      }
    }
    logger.info(`[pipeline] ${owner}/${accountNumber}: ${newTxns.length} new of ${txns.length}, ${pendingResolved} pending resolved`, {
      owner, accountNumber, newCount: newTxns.length, total: txns.length, pendingResolved,
    });

    // Memo/beneficiary detail only becomes available once a transaction settles — re-run
    // categorization now that it's here, unless the user already categorized it manually.
    for (const { id, txn, previousCategorySource } of resolved) {
      if (isUserCategorized(previousCategorySource)) continue;
      if (!txn.memo && company !== 'hapoalim') continue;
      try {
        const { category, source } = txn.memo
          ? await categorize(txn.description, txn.memo)
          : (await standingOrderCategory(txn)) ?? { category: null, source: null };
        if (category) await updateCategoryAuto(id, category, source);
      } catch (err) {
        logger.error(`Failed to re-categorize resolved txn ${id}: ${err.message}`, { id, error: err.message });
      }
    }

    for (const txn of newTxns) {
      try {
        let { category, source } = await categorizeTxn(txn);
        const carried = txn._carried ?? null;
        if (carried && isUserCategorized(carried.categorySource)) {
          category = carried.category ?? null;
          source = carried.categorySource;
        }
        const carriedMessageId = carried?.telegramMessageId ?? null;

        // Save first so spending query includes this transaction
        await saveTxn(txn, accountNumber, owner, category, source, carriedMessageId);

        const txnMonth = txnMonthOf(txn.date);
        const isCarriedEpisodic = Boolean(carried?.episodic || carried?.project);
        const budgetInfo = category && !carried?.ignored && !isCarriedEpisodic ? await getMonthlyBudgetInfo(category, txnMonth) : null;
        const historicalCatchUp = catchUp && (Date.now() - new Date(txn.date).getTime()) > DEFAULT_LOOKBACK_DAYS * 86400000;
        if (!notify || historicalCatchUp) {
          logger.info('[pipeline] notification suppressed for backfill', { id: txn._id });
        } else if (txn._suppressNotify) {
          // Already announced while pending (or explicitly ignored): don't post it again.
          // Point the existing message at the new doc id so its buttons keep working.
          if (carriedMessageId != null) {
            await updateMessageText(carriedMessageId, txn, accountNumber, owner, txn._id, category, budgetInfo, carried?.ignored ?? false)
              .catch(e => logger.error('carried telegram update failed: ' + e.message, { id: txn._id }));
          }
          logger.info(`[pipeline] ${owner}/${accountNumber}: skipped duplicate Telegram notification`, { id: txn._id, carriedFrom: txn._carriedFrom ?? null });
        } else {
          const messageId = await sendTransaction(txn, accountNumber, owner, txn._id, category, budgetInfo);
          if (messageId) await updateTelegramMessageId(txn._id, messageId);
        }
        totalNew++;
      } catch (err) {
        const msg = `Failed to process txn ${txn.description}: ${err.message}`;
        logger.error(msg, { description: txn.description, error: err.message });
        errors.push(msg);
      }

      // Telegram group rate limit: 20 msg/min — stay safe with 3s gap
      await new Promise(r => setTimeout(r, 3000));
    }
  }

  // Bank "דירקט" lines duplicate the Isracard Direct card's own rows — ignore them once matched. Runs after
  // every scrape (card rows and bank rows arrive in different runs); never fails the pipeline.
  try {
    const { matches, unmatched } = notify ? await applyDirectMatches() : { matches: [], unmatched: [] };
    logger.info('[pipeline] Direct cross-match', { matched: matches.length, unmatched: unmatched.length });
    for (const { bank } of matches) {
      if (!bank.telegramMessageId) continue;
      await updateMessageText(bank.telegramMessageId, bank, bank.accountNumber, bank.owner, bank.id, bank.category, null, true)
        .catch(e => logger.error('direct-match telegram update failed: ' + e.message));
    }
  } catch (err) {
    logger.error('[pipeline] Direct cross-match failed: ' + err.message, { error: err.message });
  }

  try {
    const projRes = notify ? await checkProjectOverPlanAlerts({
      send: t => getBot().sendMessage(TELEGRAM_CHAT_ID, t, { parse_mode: 'HTML' }),
    }) : { alerted: [] };
    if (projRes.alerted.length) {
      logger.info('[pipeline] Project over-plan alerts sent', { alerted: projRes.alerted });
    }
  } catch (err) {
    logger.error('[pipeline] Project over-plan alerts failed: ' + err.message, { error: err.message });
  }

  logger.info(`[pipeline] Done — ${totalNew} new transactions processed`, {
    totalNew, totalFound, pendingResolved: totalPendingResolved,
  });

  await logger.logScrapeRun({
    startDate: startDate.toISOString().slice(0, 10),
    profiles,
    totalFound,
    totalNew,
    pendingResolved: totalPendingResolved,
    engines,
    errors,
  });

  return { totalNew, errors };
}
