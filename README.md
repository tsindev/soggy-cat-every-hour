# SOGGY CAT EVERY HOUR

Posts one picture or video from `media/` to [xitter.space](https://xitter.space) every hour, from GitHub Actions.

Xitter's public JSON API (`/api/v1`, documented at <https://xitter.space/api>) is what the bot talks to: upload the file, then publish a post with `media_ids`. `bot.mjs` needs nothing but Node 20+.

## How it works

- `.github/workflows/post.yml` runs `node bot.mjs` at minutes 7, 22, 37 and 52 of every hour (`cron: "7,22,37,52 * * * *"`). Not minute 0: GitHub says the top of the hour is its busiest minute and queued runs can be dropped there. Four attempts rather than one because the scheduler is best-effort — a slot can start late or be dropped entirely — and the bot still posts at most once per hour, so the extra attempts are cheap no-ops.
- The order is random, not alphabetical: `media/` is shuffled once with a fixed seed, so every run agrees on the same order without storing it. `state.json` keeps a cursor into that order and each post moves it on one file, so nothing repeats until every file has been posted once. A skipped or delayed run simply moves to the next file.
- `state.json` also remembers the last post, so a second run in the same hour (a retry, or pressing **Run workflow** twice) is skipped instead of posting twice. The workflow commits it back so the memory survives.
- JPG, PNG, GIF and WebP go up in one `POST /media` request when they are under 16 MiB. Video and bigger files use the documented chunked upload (`POST /media/uploads` → segments → finalize) and wait for the instance to finish converting.
- The caption is the file name without its extension (`aww look at him.jpg` → "aww look at him"), with `(hq)`/`(uncropped)`/`(caption)` dropped and `_S` read as `'S`.

## Setup

1. **Put this folder on GitHub** and push it (public or private both work). If it isn't a repository yet:

   ```sh
   git init && git add -A && git commit -m "soggy cat every hour"
   gh repo create soggy-cat-every-hour --private --source=. --push
   ```
2. **Make a token.** Sign in at <https://xitter.space>, open <https://xitter.space/account/api>, and create a token named e.g. `soggy cat bot` with **Read and write**. Copy the `xit_...` value — it is shown once.
3. **Store it as a repository secret** named `XITTER_TOKEN`:

   ```sh
   gh secret set XITTER_TOKEN        # paste the token when asked
   ```

   Or Settings → Secrets and variables → Actions → New repository secret. Changing or resetting your xitter password revokes the token, so make a new one then.
4. **Run it once by hand** to check: Actions → *Post a soggy cat every hour* → **Run workflow** with `dry_run` ticked, then again unticked. The log shows the chosen file, the account, and the post URL.
5. That's it. The schedule takes over. Nothing needs to stay running.

### Keep the token out of the repository

The token lives only in the `XITTER_TOKEN` secret, never in a file here — this works the same whether the repository is public or private. Anyone who can read the repo can read the code, but not the secret, and GitHub masks secret values in workflow logs. A public repo needs no other change: the workflow only runs on the schedule and on manual dispatch, so nobody can trigger it through a pull request, and forks never receive the secret. If the token ever leaks anyway, delete it at `<instance>/account/api` and make a new one — that is also how you revoke it for good.

Optional repository **variables** (Settings → Secrets and variables → Actions → Variables tab):

| Variable | Default | Meaning |
| --- | --- | --- |
| `XITTER_BASE` | `https://xitter.space` | Another Xitter instance to post to |
| `CAPTION_TEMPLATE` | `{name}` | Caption text; `{name}` is the file name. Set to empty for media-only posts |

## Running it locally

```sh
export XITTER_TOKEN=xit_...
node bot.mjs --dry-run     # show the hour's file and caption, no network
node bot.mjs               # actually post
```

`--force` posts even if `state.json` says this hour is done. `MEDIA_DIR`, `STATE_FILE` and `CAPTION_TEMPLATE` can be set to try other folders without touching the repo.

## Good to know

- GitHub starts scheduled runs a few minutes late under load (occasionally more); the clock-based rotation means that changes only *when*, never *which* picture.
- The rotation wraps: after all 407 files it starts over at the first one, so a full cycle takes about 17 days. Add or remove files freely — the shuffle is recomputed on each run, so new files join the order and the cursor carries on from its index.
- Want a different random order? Change `ORDER_SEED` at the top of `bot.mjs`. Because the next file comes from the cursor, the new order takes effect from the next post without repeating anything already sent.
- In a public repository GitHub disables a schedule after 60 days without repository activity. The hourly state commit adds a commit every run, which should keep it alive, but GitHub doesn't spell out what counts as activity. If runs ever stop, `gh workflow list --all` shows `disabled_inactivity` and `gh workflow enable post.yml` (or the Actions tab's **Enable workflow**) turns it back on.
- A schedule slot can fire late or not at all; GitHub documents this as best-effort behaviour with no upper bound on the delay and no replay of a dropped slot. The next slot in the hour covers it, and if a whole hour is lost the rotation just skips that file — it never repeats one.
- Failing runs are quiet: nothing pings you. The Actions tab and GitHub's own failed-run notifications (to whoever last edited the cron) are the record.
- Delete the token or change your xitter password and every run fails until you set a new `XITTER_TOKEN`; the bot says `401 Send a personal token…` in the log when that happens.
- To post less or more often, edit the `cron:` line — rotation follows the file count either way.
- Every media file must be in the repository for Actions to see it. The folder is ~245 MB, which is fine for a normal GitHub repository.
