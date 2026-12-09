# Centrifuge bootstrap

When PRM connects to Centrifuge, only changes made from then on are sent. The bootstrap sends everything PRM already held before that.

## What it does

| Step | What |
|------|------|
| 1 | Re-checks the account-type migration (remaps local types to protocol types and parks the rest). |
| 2 | Every account, 100 at a time in id order. If Centrifuge already has the account (looked up by Instagram pk, otherwise by username), it is linked and one observation commit is sent, dated by the account's last scrape. If not, it is created along with every profile picture PRM kept, oldest first. Each account's posts and highlights follow. Banned, merged and parked accounts are skipped, and so are accounts the share mode doesn't allow. |
| 3 | Subscribes every visible account that is linked or shareable, then pulls what Centrifuge has for them. |
| 4 | Pulls the history Centrifuge already holds for every subscribed account (subscribing only delivers newer commits). Skipped when the pull mode is `none`. |
| 5 | Every stored follower and following list, each edge dated when PRM first saw it. |

Pictures and post slides are read back from PRM-S3 and uploaded before each account's transaction. Up to 64 images move at once, and the next 32 accounts' images upload while the current one is written. Accounts are still written one at a time in id order, so the saved place always means "everything up to here is done". These limits are `TRANSFER_CONCURRENCY` and `ACCOUNTS_AHEAD` in `server/centrifuge/bootstrap-steps/accounts.ts`.

After every 100 accounts it sends the outbox and waits until fewer than 500 commits are pending. If the outbox stops draining for 10 minutes, the run stops with the last push error.

## Running it from Settings

1. Start Centrifuge and check that Settings → Centrifuge says it is reachable.
2. In Settings → Centrifuge → Sync → Bootstrap, press **Start** (or **Resume** if an earlier run stopped part-way).

It runs in the background inside PRM, and PRM stays usable. Its commits go out through the same push as everything else, which never sends two batches at once, so nothing is sent twice.

- **Stop** finishes the account it is on, waits for uploads already started for the next few, and then stops. **Resume** carries on after the last account written; the next few accounts' images are read from PRM-S3 again, but not uploaded again, because Centrifuge already has them.
- **Restart from the beginning** forgets earlier progress and goes through every account again. Accounts already sent are not duplicated: they are linked by then and each gets one observation.
- Saving or removing the Centrifuge endpoint in Settings stops a running bootstrap the same way.
- Restarting or stopping PRM mid-run is safe: the account in progress is rolled back, and **Resume** starts with it.

A **Timing** panel under the buttons shows where step 2's time goes, live while it runs and for the last run after. It is kept in memory, so it resets when PRM restarts.

- The top line is a guess at what is holding the run back.
- The rates are for the last minute (accounts per minute, images per second, and Mbit/s read from PRM-S3 and uploaded), with the average for the run under each.
- **Commit loop**: the share of the run spent waiting for image prep, writing accounts, pushing the outbox, and reading pages. These run one at a time, so the biggest bar is the bottleneck.
- **Per item**: count, average, max and total for each S3 read, upload-intent call, PUT, wait for a transfer slot, post-row read, account check and Centrifuge lookup. Many run at once, so their totals add up to more than the run.
- **Now**: transfers active and queued, accounts being prepared, and how many database connections are busy or being waited for.

The same figures go to the server log after every 100 accounts, on lines starting `[bootstrap] timing:`.

Progress shows under the buttons (`Bootstrap: step 2 of 5 · 1,204 / 5,310 · running`), then `Bootstrap finished <date>`. If the run fails (for example, the outbox stops draining), the reason shows there too.

## Editing while it runs

You can edit accounts while the bootstrap runs.

- An account the bootstrap has already done is linked, so the edit goes out as a normal change.
- An account it hasn't reached yet gets its create queued along with the edit. When the bootstrap reaches it, it sees the queued create and sends one observation with the account's full state instead of creating it again. That account only sends its current picture, not its older ones (the same as an account Centrifuge already had).

## Running it from the command line

The CLI is still there, for running the bootstrap with PRM stopped:

```powershell
npm run centrifuge:bootstrap
```

Options:

- `-- --steps 2,3` runs only those steps.
- `-- --restart` forgets earlier progress and starts again from the first account.

Ctrl+C stops after the current account; a second Ctrl+C quits at once. Either way, running the same command again carries on.

Only one bootstrap runs at a time: the CLI refuses to start while the app is running one, and the other way round (a Postgres advisory lock). **Don't run the CLI while the PRM app is up**: the app's push worker and the CLI would both send the outbox.

It uses the endpoint saved on the Settings page, or the `CENTRIFUGE_*` environment variables when `CENTRIFUGE_ENABLED=true`. It refuses to run, and exits 1, when Centrifuge is disabled or the handshake fails.

When it finishes it prints one line per step (`step 2: 5310 done, 12 skipped, 0 failed (...)`). It exits 1 if any account failed.

## Resuming

Every account is handled in one transaction, and that transaction also saves the step's cursor. However the run stops (Stop, Ctrl+C, a crash, a restart of PRM, or a push error), the next run carries on after the last finished account. Steps 1 and 3 remember that they finished and are skipped next time; restart to run them again.

## Failures

- **An account failed**: the server log has `[bootstrap] account <id> failed: <reason>`, and Settings shows how many failed in the last run. The run moves past it. Fix the cause, then send just that account by editing it, or restart.
- **A picture couldn't be uploaded**: logged as `picture <url> not uploaded`. The account is still sent without that picture.
- **The outbox is not draining**: check the push error in Settings (or Centrifuge's logs), fix it, and press Resume.

## Known gaps

- A linked account only sends its current picture, and it doesn't mark an HQ local copy as replacing an LQ copy on Centrifuge.
