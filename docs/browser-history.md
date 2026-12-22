# Browser conversation history

The `/codex/` chat starts with up to 20 recent message/activity entries. Scrolling
within 160 px of the top fetches the preceding page. The older-messages button is
also available. Prepending a page preserves the current reading position, and
reconnecting retains history already downloaded by that browser.

A long turn can span several pages. Consecutive tool/thought entries are represented
by a small activity summary; expanding it fetches 20 activity previews at a time.
Long messages and outputs have an explicit **Load full content** action. The
activity timeline opens a separate event stream only while its view is open.
Live chat updates send changed entries rather than replaying the initial page.

The gateway keeps a disposable SQLite cache at
`$CODEX_HOME/structure-web/history.sqlite` (alongside its WAL/SHM files). It indexes
turn links, entry order, and individual item bodies. Pagination cursors anchor to
stable thread/turn/entry identities rather than offsets, so new arrivals do not
shift older pages. A page reads indexed previews; full item bodies are fetched
only when requested. Fingerprints avoid rewriting unchanged turns after restart.

The native Codex history is authoritative. When a page reaches an uncached boundary,
the gateway requests an older native page and caches it. Concurrent requests for
the same boundary share one upstream request. Cached pages survive gateway
restarts; the cache does not send prompts or resume agents. All history/detail
routes retain the existing authentication and conversation checks.

Updated engines return five native turns per history request by default and serve
these read-only requests outside the mutation queue. Already-running older engines
continue to work through the gateway adapter, including its passive-state fallback;
they may still return larger internal pages. Updating the gateway does not require
restarting an engine or its agents.

Validation: `npm test`, `npm run typecheck`, `npm run build`, and the isolated
`test/web-history.mjs` browser integration test. The browser test covers automatic
scrollback, stable position, reconnect retention, on-demand details, live arrivals,
and reuse of cached native pages. PostgreSQL-backed package tests require a test
PostgreSQL instance. `test/web-native.mjs` uses a local mock model with real Codex.
