# Website Usage Tracker

This repo contains a Greasemonkey/Tampermonkey userscript that records daily usage for only the websites you choose.

It tracks:

- how many distinct tab sessions a tracked website had
- the timestamp for each session start
- active time for each session
- total active time per tracked website per day

## Install

1. Open your userscript manager.
2. Create a new userscript.
3. Paste in `website-usage-tracker.user.js`.
4. Edit the `@match` lines in the userscript header.
5. Edit the `TRACKED_SITES` list near the top of the file.
6. Save the userscript.

## Configure Sites

The `@match` lines decide where the userscript is allowed to run. Add one line per site:

```js
// @match        *://example.com/*
// @match        *://*.example.com/*
// @match        *://news.ycombinator.com/*
// @match        https://github.com/your-org/*
```

Then keep `TRACKED_SITES` in sync. This second list is the script's own safety filter and label source:

```js
const TRACKED_SITES = [
  'example.com',                 // example.com and subdomains
  '*.reddit.com',                // subdomains only
  'https://github.com/your-org', // origin plus path prefix
  /^https:\/\/(www\.)?youtube\.com\/watch\b/,
];
```

After changing metadata lines like `@match`, some userscript managers require saving/reinstalling the script before the new website list takes effect.

## View Stats

Use your userscript manager menu on any page:

- `Show website usage stats`
- `Export website usage JSON`
- `Reset website usage data`

The stats are stored locally in the userscript manager's storage under `websiteUsageTracker.v1`.

## Timing Behavior

Time is counted while the page is visible. If the page has no activity for five minutes, it stops adding active time until activity resumes. The current session is saved every 15 seconds and when the page is hidden or closed.

Reloads in the same tab are merged into the same session when the page comes back within two minutes. This avoids counting single-page-app project switches or other full-tab refreshes as separate opens.
