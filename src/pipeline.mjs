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

export async function runPipeline({ companies, startDate: startDateOverride } = {}) {
  const startDate = startDateOverride ?? (() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return d;
  })();
  logger.info('[pipeline] Start date', { startDate: startDate.toISOString().slice(0, 10) });

  const { results: accounts, errors: scrapeErrors } = await scrapeAll(startDate, { companies });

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
    if (bankScraped) {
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
    if (purgedPending.length) {
      const carried = carryPurgedDecisions(purgedPending, newTxns);
      if (carried.length) logger.info(`[pipeline] ${owner}/${accountNumber}: carried user decisions from purged pending`, { carried });
    }
    totalPendingResolved += pendingResolved;
    logger.info(`[pipeline] ${owner}/${accountNumber}: ${newTxns.length} new of ${txns.length}, ${pendingResolved} pending resolved`, {
      owner, accountNumber, newCount: newTxns.length, total: txns.length, pendingResolved,
    });

    // Memo/beneficiary detail only becomes available once a transaction settles — re-run
    // categorization now that it's here, unless the user already categorized it manually.
    for (const { id, txn, previousCategorySource } of resolved) {
      if (isUserCategorized(previousCategorySource) || !txn.memo) continue;
      try {
        const { category, source } = await categorize(txn.description, txn.memo);
        if (category) await updateCategoryAuto(id, category, source);
      } catch (err) {
        logger.error(`Failed to re-categorize resolved txn ${id}: ${err.message}`, { id, error: err.message });
      }
    }

    for (const txn of newTxns) {
      try {
        let { category, source } = await categorize(txn.description, txn.memo);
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
        if (txn._suppressNotify) {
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
    const { matches, unmatched } = await applyDirectMatches();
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
    const projRes = await checkProjectOverPlanAlerts({
      send: t => getBot().sendMessage(TELEGRAM_CHAT_ID, t, { parse_mode: 'HTML' }),
    });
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
    errors,
  });

  return { totalNew, errors };
}
