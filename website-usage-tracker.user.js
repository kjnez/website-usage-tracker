// ==UserScript==
// @name         Website Usage Tracker
// @namespace    local.website-usage-tracker
// @version      1.0.1
// @description  Track daily sessions, opening times, per-session duration, and total time for configured websites.
// @author       local
// @match        *://example.com/*
// @match        *://*.example.com/*
// Add one @match line per website you want to track.
// Examples:
// @match        *://news.ycombinator.com/*
// @match        *://*.reddit.com/*
// @match        https://github.com/your-org/*
// @run-at       document-start
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @grant        GM.registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  'use strict';

  /*
   * Edit this list to choose what gets tracked.
   * Keep it in sync with the @match lines above so the script only runs where
   * it can record usage.
   *
   * Matching rules:
   * - "example.com" tracks example.com and all subdomains.
   * - "*.example.com" tracks only subdomains, not example.com itself.
   * - "https://example.com/docs" tracks only that origin and path prefix.
   * - /regex/ patterns are tested against the full current URL.
   */
  const TRACKED_SITES = [
    'example.com',
    // 'news.ycombinator.com',
    // '*.reddit.com',
    // 'https://github.com/your-org',
    // /^https:\/\/(www\.)?youtube\.com\/watch\b/,
  ];

  const SETTINGS = {
    storageKey: 'websiteUsageTracker.v1',
    tabSessionKey: 'websiteUsageTracker.activeVisit.v1',
    heartbeatMs: 15_000,
    idleAfterMs: 5 * 60_000,
    resumeWithinMs: 2 * 60_000,
    dashboardHash: '#website-usage-tracker',
  };

  const now = () => Date.now();
  const createVisitId = () => `${now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const page = {
    host: location.hostname.toLowerCase(),
    path: location.pathname,
  };

  const matchedSite = getMatchedSite();
  if (!matchedSite) {
    registerMenuCommands();
    return;
  }

  let currentVisit = null;
  let started = false;
  let finalized = false;
  let visibleSince = document.visibilityState === 'visible' ? now() : null;
  let activeMs = 0;
  let lastActivityAt = now();
  let lastRecordedUrl = location.href;

  registerMenuCommands();
  startVisit();

  window.addEventListener('focus', markActivity, true);
  window.addEventListener('blur', flushVisit, true);
  window.addEventListener('mousemove', markActivity, true);
  window.addEventListener('keydown', markActivity, true);
  window.addEventListener('scroll', markActivity, true);
  window.addEventListener('pointerdown', markActivity, true);
  document.addEventListener('visibilitychange', onVisibilityChange, true);
  window.addEventListener('pagehide', finalizeVisit, true);
  window.addEventListener('beforeunload', finalizeVisit, true);

  setInterval(flushVisit, SETTINGS.heartbeatMs);
  installSpaUrlWatcher();
  maybeOpenDashboardFromHash();

  function getMatchedSite() {
    const url = location.href;
    return TRACKED_SITES.find((rule) => matchesRule(rule, url, page.host, page.path)) || null;
  }

  function matchesRule(rule, url, host, path) {
    if (rule instanceof RegExp) return rule.test(url);

    const raw = String(rule).trim().toLowerCase();
    if (!raw) return false;

    if (raw.startsWith('http://') || raw.startsWith('https://')) {
      try {
        const parsed = new URL(raw);
        const expectedPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
        const currentPath = path.replace(/\/+$/, '');
        return (
          location.protocol === parsed.protocol &&
          host === parsed.hostname.toLowerCase() &&
          (!expectedPath || currentPath === expectedPath || currentPath.startsWith(`${expectedPath}/`))
        );
      } catch (_error) {
        return false;
      }
    }

    if (raw.startsWith('*.')) {
      const domain = raw.slice(2);
      return host.endsWith(`.${domain}`);
    }

    return host === raw || host.endsWith(`.${raw}`);
  }

  async function startVisit() {
    if (started) return;
    started = true;

    const siteLabel = labelForRule(matchedSite);
    const date = localDateKey(new Date());
    const tabSession = readTabSession(siteLabel);
    currentVisit = {
      id: tabSession?.id || createVisitId(),
      site: siteLabel,
      host: page.host,
      url: location.href,
      title: document.title || '',
      date,
      openedAt: tabSession?.openedAt || new Date().toISOString(),
      closedAt: null,
      durationMs: tabSession?.durationMs || 0,
      lastSeenAt: new Date().toISOString(),
    };
    activeMs = currentVisit.durationMs;

    const db = await readDb();
    const day = ensureDay(db, currentVisit.date);
    const site = ensureSite(day, currentVisit.site, page.host);
    const storedVisit = findVisit(db, currentVisit.date, currentVisit.site, currentVisit.id);
    if (storedVisit) {
      const previousDuration = storedVisit.durationMs || 0;
      Object.assign(storedVisit, currentVisit);
      site.totalMs = Math.max(0, (site.totalMs || 0) + currentVisit.durationMs - previousDuration);
    } else {
      site.opens += 1;
      site.visits.push(currentVisit);
    }
    saveTabSession();
    await writeDb(db);
  }

  async function flushVisit() {
    if (!currentVisit || finalized) return;

    accrueVisibleTime();
    currentVisit.durationMs = activeMs;
    currentVisit.title = document.title || currentVisit.title;
    currentVisit.url = location.href;
    currentVisit.lastSeenAt = new Date().toISOString();
    currentVisit.closedAt = null;
    saveTabSession();

    const db = await readDb();
    const storedVisit = findVisit(db, currentVisit.date, currentVisit.site, currentVisit.id);
    if (!storedVisit) return;

    const previousDuration = storedVisit.durationMs || 0;
    Object.assign(storedVisit, currentVisit);
    const site = ensureSite(ensureDay(db, currentVisit.date), currentVisit.site, page.host);
    site.totalMs = Math.max(0, (site.totalMs || 0) + currentVisit.durationMs - previousDuration);

    await writeDb(db);
  }

  async function finalizeVisit() {
    if (!currentVisit || finalized) return;
    finalized = true;

    accrueVisibleTime();
    currentVisit.durationMs = activeMs;
    currentVisit.closedAt = new Date().toISOString();
    currentVisit.lastSeenAt = currentVisit.closedAt;
    saveTabSession();

    const db = await readDb();
    const storedVisit = findVisit(db, currentVisit.date, currentVisit.site, currentVisit.id);
    if (storedVisit) {
      const previousDuration = storedVisit.durationMs || 0;
      Object.assign(storedVisit, currentVisit);
      const site = ensureSite(ensureDay(db, currentVisit.date), currentVisit.site, page.host);
      site.totalMs = Math.max(0, (site.totalMs || 0) + currentVisit.durationMs - previousDuration);
      await writeDb(db);
    }
  }

  function readTabSession(siteLabel) {
    try {
      const raw = sessionStorage.getItem(SETTINGS.tabSessionKey);
      if (!raw) return null;

      const value = JSON.parse(raw);
      if (!value || typeof value !== 'object') return null;
      if (value.site !== siteLabel) return null;
      if (value.date !== localDateKey(new Date())) return null;
      if (!value.id || !value.openedAt) return null;

      const lastSeen = Date.parse(value.lastSeenAt || value.openedAt);
      if (!Number.isFinite(lastSeen) || now() - lastSeen > SETTINGS.resumeWithinMs) return null;

      return {
        id: String(value.id),
        site: String(value.site),
        date: String(value.date),
        openedAt: String(value.openedAt),
        durationMs: Math.max(0, Number(value.durationMs) || 0),
      };
    } catch (_error) {
      return null;
    }
  }

  function saveTabSession() {
    if (!currentVisit) return;

    try {
      sessionStorage.setItem(
        SETTINGS.tabSessionKey,
        JSON.stringify({
          id: currentVisit.id,
          site: currentVisit.site,
          date: currentVisit.date,
          openedAt: currentVisit.openedAt,
          durationMs: currentVisit.durationMs || activeMs || 0,
          lastSeenAt: currentVisit.lastSeenAt || new Date().toISOString(),
        }),
      );
    } catch (_error) {
      // Browsers can block sessionStorage; tracking still works without reload merging.
    }
  }

  function onVisibilityChange() {
    markActivity();
    if (document.visibilityState === 'visible') {
      visibleSince = now();
    } else {
      accrueVisibleTime();
      visibleSince = null;
      flushVisit();
    }
  }

  function markActivity() {
    lastActivityAt = now();
  }

  function accrueVisibleTime() {
    if (document.visibilityState !== 'visible' || visibleSince === null) return;

    const current = now();
    const windowMs = current - visibleSince;
    const idleMs = current - lastActivityAt;

    if (idleMs <= SETTINGS.idleAfterMs) {
      activeMs += windowMs;
    } else {
      const activeCutoff = Math.max(0, SETTINGS.idleAfterMs - (lastActivityAt - visibleSince));
      activeMs += Math.min(windowMs, activeCutoff);
    }

    visibleSince = current;
  }

  function installSpaUrlWatcher() {
    const originalPushState = history.pushState;
    const originalReplaceState = history.replaceState;

    history.pushState = function (...args) {
      const result = originalPushState.apply(this, args);
      onPotentialUrlChange();
      return result;
    };

    history.replaceState = function (...args) {
      const result = originalReplaceState.apply(this, args);
      onPotentialUrlChange();
      return result;
    };

    window.addEventListener('popstate', onPotentialUrlChange, true);
  }

  function onPotentialUrlChange() {
    window.setTimeout(() => {
      if (location.href === lastRecordedUrl) return;
      lastRecordedUrl = location.href;
      flushVisit();
    }, 0);
  }

  function registerMenuCommands() {
    const register = getMenuRegister();
    if (!register) return;

    register('Show website usage stats', showDashboard);
    register('Export website usage JSON', exportJson);
    register('Reset website usage data', resetAllData);
  }

  function maybeOpenDashboardFromHash() {
    if (location.hash === SETTINGS.dashboardHash) {
      window.setTimeout(showDashboard, 250);
    }
  }

  async function showDashboard() {
    await flushVisit();

    const existing = document.getElementById('wut-dashboard');
    if (existing) {
      existing.remove();
      return;
    }

    const db = await readDb();
    const root = document.createElement('div');
    root.id = 'wut-dashboard';
    root.attachShadow({ mode: 'open' });

    const shadow = root.shadowRoot;
    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          color-scheme: light dark;
          font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        }

        .backdrop {
          position: fixed;
          inset: 0;
          z-index: 2147483647;
          background: rgba(15, 23, 42, 0.45);
          display: flex;
          align-items: flex-start;
          justify-content: center;
          padding: 6vh 16px;
          box-sizing: border-box;
        }

        .panel {
          width: min(980px, 100%);
          max-height: 88vh;
          overflow: auto;
          background: Canvas;
          color: CanvasText;
          border: 1px solid color-mix(in srgb, CanvasText 18%, transparent);
          border-radius: 8px;
          box-shadow: 0 18px 60px rgba(0, 0, 0, 0.25);
        }

        header {
          position: sticky;
          top: 0;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          padding: 14px 16px;
          background: Canvas;
          border-bottom: 1px solid color-mix(in srgb, CanvasText 14%, transparent);
        }

        h1 {
          margin: 0;
          font-size: 18px;
          line-height: 1.25;
          font-weight: 650;
        }

        .actions {
          display: flex;
          gap: 8px;
          flex-wrap: wrap;
          justify-content: flex-end;
        }

        button,
        select {
          min-height: 34px;
          border: 1px solid color-mix(in srgb, CanvasText 22%, transparent);
          border-radius: 6px;
          background: Canvas;
          color: CanvasText;
          font: inherit;
          font-size: 13px;
          padding: 0 10px;
        }

        button {
          cursor: pointer;
        }

        main {
          padding: 16px;
        }

        .summary {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
          gap: 10px;
          margin-bottom: 16px;
        }

        .metric {
          border: 1px solid color-mix(in srgb, CanvasText 12%, transparent);
          border-radius: 8px;
          padding: 12px;
        }

        .metric strong {
          display: block;
          font-size: 20px;
          line-height: 1.2;
        }

        .metric span {
          display: block;
          margin-top: 3px;
          color: color-mix(in srgb, CanvasText 68%, transparent);
          font-size: 12px;
        }

        table {
          width: 100%;
          border-collapse: collapse;
          font-size: 13px;
        }

        th,
        td {
          padding: 9px 8px;
          text-align: left;
          border-bottom: 1px solid color-mix(in srgb, CanvasText 11%, transparent);
          vertical-align: top;
        }

        th {
          font-size: 12px;
          color: color-mix(in srgb, CanvasText 70%, transparent);
          font-weight: 650;
        }

        .muted {
          color: color-mix(in srgb, CanvasText 62%, transparent);
        }

        .visit-list {
          margin: 0;
          padding: 0;
          list-style: none;
        }

        .visit-list li + li {
          margin-top: 5px;
        }

        .url {
          max-width: 340px;
          overflow-wrap: anywhere;
        }

        @media (max-width: 680px) {
          .backdrop {
            padding: 0;
          }

          .panel {
            min-height: 100vh;
            max-height: 100vh;
            border-radius: 0;
            border: 0;
          }

          header {
            align-items: flex-start;
            flex-direction: column;
          }

          th:nth-child(3),
          td:nth-child(3) {
            display: none;
          }
        }
      </style>
      <div class="backdrop" part="backdrop">
        <section class="panel" role="dialog" aria-modal="true" aria-label="Website usage statistics">
          <header>
            <h1>Website Usage</h1>
            <div class="actions">
              <select id="date-select" aria-label="Date"></select>
              <button id="export">Export JSON</button>
              <button id="reset-today">Reset Day</button>
              <button id="close">Close</button>
            </div>
          </header>
          <main id="content"></main>
        </section>
      </div>
    `;

    document.documentElement.appendChild(root);

    const dateSelect = shadow.getElementById('date-select');
    const content = shadow.getElementById('content');
    const dates = Object.keys(db.days || {}).sort().reverse();
    const today = localDateKey(new Date());
    const selectedDate = dates.includes(today) ? today : dates[0] || today;

    if (!dates.includes(today)) dates.unshift(today);
    for (const date of dates) {
      const option = document.createElement('option');
      option.value = date;
      option.textContent = date;
      dateSelect.appendChild(option);
    }
    dateSelect.value = selectedDate;

    const render = () => renderDay(content, db, dateSelect.value);
    dateSelect.addEventListener('change', render);
    shadow.getElementById('close').addEventListener('click', () => root.remove());
    shadow.querySelector('.backdrop').addEventListener('click', (event) => {
      if (event.target === event.currentTarget) root.remove();
    });
    shadow.getElementById('export').addEventListener('click', exportJson);
    shadow.getElementById('reset-today').addEventListener('click', async () => {
      if (!window.confirm(`Reset usage data for ${dateSelect.value}?`)) return;
      const latest = await readDb();
      delete latest.days[dateSelect.value];
      await writeDb(latest);
      root.remove();
      showDashboard();
    });

    render();
  }

  function renderDay(container, db, date) {
    const day = db.days[date] || { sites: {} };
    const sites = Object.values(day.sites || {}).sort((a, b) => (b.totalMs || 0) - (a.totalMs || 0));
    const totalSessions = sites.reduce((sum, site) => sum + (site.opens || 0), 0);
    const totalMs = sites.reduce((sum, site) => sum + (site.totalMs || 0), 0);

    container.innerHTML = `
      <section class="summary">
        <div class="metric"><strong>${sites.length}</strong><span>Tracked sites</span></div>
        <div class="metric"><strong>${totalSessions}</strong><span>Total sessions</span></div>
        <div class="metric"><strong>${formatDuration(totalMs)}</strong><span>Total active time</span></div>
      </section>
      ${
        sites.length
          ? `<table>
              <thead>
                <tr>
                  <th>Site</th>
                  <th>Sessions</th>
                  <th>Total</th>
                  <th>Session details</th>
                </tr>
              </thead>
              <tbody>
                ${sites.map(renderSiteRow).join('')}
              </tbody>
            </table>`
          : '<p class="muted">No visits recorded for this day.</p>'
      }
    `;
  }

  function renderSiteRow(site) {
    const visits = [...(site.visits || [])].sort((a, b) => String(a.openedAt).localeCompare(String(b.openedAt)));
    return `
      <tr>
        <td>
          <strong>${escapeHtml(site.label || site.host)}</strong>
          <div class="muted">${escapeHtml(site.host || '')}</div>
        </td>
        <td>${site.opens || visits.length}</td>
        <td>${formatDuration(site.totalMs || 0)}</td>
        <td>
          <ul class="visit-list">
            ${visits
              .map(
                (visit) => `
                  <li>
                    <strong>${formatTime(visit.openedAt)}</strong>
                    <span class="muted">for ${formatDuration(visit.durationMs || 0)}</span>
                    <div class="url">${escapeHtml(visit.url || '')}</div>
                  </li>
                `,
              )
              .join('')}
          </ul>
        </td>
      </tr>
    `;
  }

  async function exportJson() {
    await flushVisit();
    const db = await readDb();
    const blob = new Blob([JSON.stringify(db, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `website-usage-${localDateKey(new Date())}.json`;
    link.style.display = 'none';
    document.documentElement.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  async function resetAllData() {
    if (!window.confirm('Reset all website usage data?')) return;
    await deleteValue(SETTINGS.storageKey);
  }

  async function readDb() {
    const fallback = { version: 1, days: {} };
    const value = await getValue(SETTINGS.storageKey, fallback);
    if (!value || typeof value !== 'object') return fallback;
    if (!value.days || typeof value.days !== 'object') value.days = {};
    return value;
  }

  async function writeDb(db) {
    db.updatedAt = new Date().toISOString();
    await setValue(SETTINGS.storageKey, db);
  }

  function ensureDay(db, date) {
    if (!db.days[date]) db.days[date] = { sites: {} };
    if (!db.days[date].sites) db.days[date].sites = {};
    return db.days[date];
  }

  function ensureSite(day, label, host) {
    if (!day.sites[label]) {
      day.sites[label] = {
        label,
        host,
        opens: 0,
        totalMs: 0,
        visits: [],
      };
    }
    return day.sites[label];
  }

  function findVisit(db, date, siteLabel, id) {
    const site = db.days?.[date]?.sites?.[siteLabel];
    if (!site) return null;
    return site.visits.find((visit) => visit.id === id) || null;
  }

  function labelForRule(rule) {
    if (rule instanceof RegExp) return rule.toString();
    return String(rule).trim().toLowerCase();
  }

  function localDateKey(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function formatTime(iso) {
    if (!iso) return 'open';
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function formatDuration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    if (hours) return `${hours}h ${minutes}m`;
    if (minutes) return `${minutes}m ${secs}s`;
    return `${secs}s`;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => {
      const entities = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;',
      };
      return entities[char];
    });
  }

  function getMenuRegister() {
    if (typeof GM_registerMenuCommand === 'function') return GM_registerMenuCommand;
    if (typeof GM !== 'undefined' && typeof GM.registerMenuCommand === 'function') {
      return (name, callback) => GM.registerMenuCommand(name, callback);
    }
    return null;
  }

  async function getValue(key, defaultValue) {
    if (typeof GM_getValue === 'function') return GM_getValue(key, defaultValue);
    if (typeof GM !== 'undefined' && typeof GM.getValue === 'function') return GM.getValue(key, defaultValue);
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : defaultValue;
  }

  async function setValue(key, value) {
    if (typeof GM_setValue === 'function') return GM_setValue(key, value);
    if (typeof GM !== 'undefined' && typeof GM.setValue === 'function') return GM.setValue(key, value);
    localStorage.setItem(key, JSON.stringify(value));
  }

  async function deleteValue(key) {
    if (typeof GM_deleteValue === 'function') return GM_deleteValue(key);
    if (typeof GM !== 'undefined' && typeof GM.deleteValue === 'function') return GM.deleteValue(key);
    localStorage.removeItem(key);
  }
})();
