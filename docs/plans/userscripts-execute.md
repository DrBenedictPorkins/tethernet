# Plan: run `execute_script` through `chrome.userScripts.execute`

Status: plan only. Nothing here is implemented. Written 2026-11-12.

## Problem

Verified live on 2026-11-12. On chatgpt.com, `execute_script` fails with:

> Evaluating a string as JavaScript violates the following Content Security Policy
> directive because 'unsafe-eval' is not an allowed source of script

Cause: `handleExecuteScriptViaAPI` (`service-worker.js:976-1035`) injects
`func: (code) => eval(code)` into the MAIN world with `chrome.scripting.executeScript`
(`service-worker.js:984-992`). The injected function is allowed. The `eval` inside it
is subject to the page's CSP. Any site without `'unsafe-eval'` blocks it.

Tampermonkey works on the same page because it uses `chrome.userScripts`, which
injects code as a script rather than evaluating a string.

Scope rule: tethernet stays generic. No ChatGPT-specific code, selectors, endpoints
or tools go into either repo. ChatGPT scripts live in the exporter project and reach
tethernet only as code strings or, after Phase 3, as file paths.

---

## 1. API facts

Sources, read 2026-11-12:

- [D1] https://developer.chrome.com/docs/extensions/reference/api/userScripts
- [D2] https://developer.chrome.com/docs/extensions/reference/permissions-list
- [D3] https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements

| Fact | Source | Status |
|---|---|---|
| `chrome.userScripts` exists from Chrome 120, MV3 only. | D1 | Verified |
| `userScripts.execute()` exists from Chrome 135. | D1 | Verified |
| Manifest: add `"userScripts"` to `permissions`. Host permissions are also required; tethernet already has `<all_urls>`. | D1 | Verified |
| Chrome 138+: the user must turn on **"Allow User Scripts"** on the extension's details page. Chrome 120-137: Developer mode must be on instead. | D1 | Verified |
| The toggle cannot be turned on by the extension. | D1, D2 ("the user must also explicitly enable") | Verified |
| `"userScripts"` has no permission warning in the permissions list. | D2 | Verified |
| Signature: `execute(injection) -> Promise<InjectionResult[]>`, where `injection = { target: { tabId, frameIds?, documentIds?, allFrames? }, js: [{ code } or { file }], world?, worldId?, injectImmediately? }`. | D1 | Verified |
| `InjectionResult = { documentId, frameId, result?, error? }`. `result` and `error` are mutually exclusive. | D1 | Verified |
| "If the script evaluates to a promise, the browser will wait for the promise to settle and return the resulting value." | D1 | Verified |
| The returned value is the script's completion value (last expression), as with `eval`. | D1 ("result of the script execution") | Partly verified |
| How results are serialized (JSON-like or structured clone), and what happens to `undefined`, `Date`, `Map`, DOM nodes. | Not in D1 | **UNVERIFIED** |
| How a rejected promise or a syntax error is reported (in `error`, or as a thrown exception from `execute`). | Not in D1 | **UNVERIFIED** |
| No `args` parameter. Data must be put into the code string. `js[].file` reads only files packaged in the extension. | D1 | Verified |
| `world: 'USER_SCRIPT'` (default) is "exempt from the page's CSP". | D1 | Verified |
| `world: 'MAIN'` is the page's own JS environment. D1 does not say whether code injected there by `execute` is exempt from the page's CSP. | D1 | **UNVERIFIED** (live test T3) |
| The USER_SCRIPT world has its own CSP, defaulting to the ISOLATED world's CSP. It governs `eval`/`new Function` inside the injected code, not the injection. Configurable with `configureWorld({ csp })`. | D1 | Verified |
| `configureWorld({ messaging })` defaults to `false`. Not needed here. | D1 | Verified |
| Availability check recommended by D1: call `chrome.userScripts.getScripts()` in `try`. It throws when the permission or the toggle is off. | D1 | Verified |
| In USER_SCRIPT world, `fetch('/same-origin-path')` sends the page origin's cookies. | Not in D1 | **UNVERIFIED** (T2) |
| Globals set in USER_SCRIPT world persist across `execute` calls for the document's lifetime. | Not in D1 | **UNVERIFIED** (T5) |
| Remote logic may run only through a documented API. The User Scripts API and the Debugger API are the named permitted APIs. Using `eval()` on a string from a remote source is a listed violation. | D3 | Verified |

### Detecting the toggle, and telling the user

Availability is a three-way state. Check it on every `execute_script` call (it is
cheap, and the user can flip the toggle at any time; there is no change event).

```
async function userScriptsState() {
  if (typeof chrome.userScripts === 'undefined') return 'off';          // <120, or toggle/dev mode off on some versions
  if (typeof chrome.userScripts.execute !== 'function') return 'old';  // Chrome 120-134
  try { await chrome.userScripts.getScripts(); return 'on'; }
  catch { return 'off'; }                                               // permission or toggle off
}
```

`'off'` and `'old'` both use the existing `eval` path (fallback).

How the user is told. Each passes the two-test rule: it is true, and flipping the
toggle changes the outcome.

1. **On failure only, in the tool error.** When the fallback path fails with a CSP
   `EvalError` and the state is `'off'`, append one sentence to the error:
   `This page blocks eval. Turn on "Allow User Scripts" for Tethernet at
   chrome://extensions/?id=<chrome.runtime.id>, then retry.` On Chrome 120-137 the
   wording says Developer mode. When the state is `'old'`, say Chrome 135+ is
   required. No message on success, and no message on sites the fallback handles.
2. **In status.** Report the state to the server so `get_connection_status` can
   return `userScripts: 'on' | 'off' | 'old'`. See the decision in section 2.
3. **In the popup (optional, needs approval: HTML/JS change).** One line plus a
   button that opens `chrome://extensions/?id=<id>` with `chrome.tabs.create`, shown
   only when the state is not `'on'`. Whether `chrome.tabs.create` may open a
   `chrome://extensions` URL is **UNVERIFIED** (T8).

---

## 2. Code locations

Line numbers are from the current `main` (`f53c146`) and
`~/dev/mcp/tethernet-mcp` as read on 2026-11-12.

### Decisions needed before Phase 1 (proposals, not made)

- **D-A. Default world for user-facing `execute_script`.** Proposal: decide after
  live test T3. If MAIN via `userScripts.execute` passes on chatgpt.com, default to
  `MAIN`: every existing script keeps seeing page globals, so nothing regresses.
  If it fails, default to `USER_SCRIPT` and let callers opt into `MAIN`.
- **D-B. A `world` parameter on `execute_script`** (`'USER_SCRIPT' | 'MAIN'`).
  This is a wire-protocol and schema change. Proposal: add it, optional.
- **D-C. How the toggle state reaches the server.** Proposal: add a
  `userScripts` field to the `hello` handshake (`offscreen/offscreen.js:46`,
  read at `service-worker.js:157-158`), alongside the 1.4.0 version handshake
  already planned. Alternative: a new extension action. Either way it is a
  protocol change.
- **D-D. Keep or drop the `eval` fallback in store builds.** See risk R2.

### Extension (this repo)

| File:line | Change |
|---|---|
| `manifest.json:6-17` | Add `"userScripts"` to `permissions`. Leave `minimum_chrome_version` unset so the fallback still serves Chrome < 135. |
| `service-worker.js:972-975` | Rewrite the comment. CSP-strict sites now work when the toggle is on. |
| `service-worker.js` (new, near `:972`) | `userScriptsState()` from section 1. |
| `service-worker.js:976-992` | Branch: when the state is `'on'`, call `chrome.userScripts.execute({ target, js: [{ code: wrap(script) }], world })`; otherwise run the existing `scripting.executeScript` + `eval` block unchanged. `target` is built exactly as today (`:981-982`). |
| `service-worker.js:994-999` | New path: `const r = results?.[0]; if (r?.error) throw new Error(r.error); rawResult = r?.result;`. The `__tethernet_error` check stays for the fallback path. |
| `service-worker.js:1001-1035` | No change. The 50 KB, `preview` and `force` logic applies to both paths. |
| `service-worker.js` fallback `catch` (`:1032-1035`) | When the error message contains `unsafe-eval` and the state is not `'on'`, append the toggle sentence from section 1. |
| `service-worker.js:2236-2261` (autorun) | Second string-eval site: `func: (c) => { (new Function(c))(); }` in MAIN at `:2250-2255`. Same branch: `userScripts.execute` with `js: [{ code: wrap(code) }]` when `'on'`, else today's path. Autorun ignores the return value. |
| `service-worker.js:157-158` / `offscreen/offscreen.js:46` | Only if D-C is approved: carry the state in `hello`. |
| `popup/popup.js`, `popup/popup.html` (near `:33`) | Only if approved: the toggle hint from section 1. |
| `onboarding/onboarding.html` / `onboarding.js` | Only if approved: one step telling the user to turn on "Allow User Scripts". |
| `SUBMISSION_NOTES.md:30, 41-45, 97` | Add a `userScripts` justification. Remove or rewrite the "known limitation" text at `:45` and `:97`. Update the permission list at `:127`. |
| `store/chrome-listing.md:66` | Add a `userScripts` line. |
| `content.js:142-143` | Comment only: the workaround it describes is no longer needed when the toggle is on. Behaviour unchanged. |

`wrap(script)`: `'{\n' + script + '\n}'`. Reason: `userScripts.execute` runs the
code as a script in the world's global scope. A top-level `const x` in one call
makes the next call that declares `x` throw "Identifier 'x' has already been
declared". Today's direct `eval` inside a function never hit this. A block keeps
`let`/`const`/`class` local and keeps the completion value
(`{ const a = 1; a + 1 }` gives `2`). Two differences remain: top-level `var` and
function declarations now become world globals instead of function locals, and a
code string that is a bare object literal (`{a: 1}`) is parsed as a block. Both are
**UNVERIFIED** against the existing callers; covered by T4.

Other string-eval sites, swept 2026-11-12:

- `service-worker.js:987` (`eval`) and `:2253` (`new Function`) are the only ones in
  the extension. `readability.js` and `turndown.js` were excluded as vendored
  libraries.
- No `Runtime.evaluate` call exists in the extension.
- Unaffected: `fetch_with_session` (`:1747-1789`), `handle_dialog` (`:1803-1840`),
  the Lighthouse/CWV and other MAIN injections (`:1855-1893`, `:1935-1967`,
  `:2009-2154`) pass real functions, not strings, so CSP does not block them.

### MCP server (`~/dev/mcp/tethernet-mcp`)

| File:line | Change |
|---|---|
| `src/mcp/tools.ts:597-645` | If D-B: add optional `world`. Update the description: works on strict-CSP sites when "Allow User Scripts" is on; `USER_SCRIPT` sees the DOM but not page JS globals. |
| `src/mcp/handlers.ts:1054-1063` | Pass `world` through. |
| `src/mcp/handlers.ts:1762-1775` | If D-C: return `userScripts` state in `get_connection_status`. |
| `src/mcp/handlers.ts:1683` (server instructions) | Autorun guidance unchanged; scripts still go through `execute_script`. |
| `src/mcp/handlers.ts:1586` (SPA detection snippet) | Reads `window.React` and similar page globals. Must run in `MAIN`. |
| `src/mcp/handlers.test.ts:107-115` | Extend the `execute_script` test to cover `world` pass-through. |

World per internal caller (only matters if the default becomes `USER_SCRIPT`):

| Caller (`handlers.ts` line of the `execute_script` call) | Needs |
|---|---|
| `measureChromeHeight` `:141`, `:174`; `dom_stats` `:349`; `get_dom_structure` `:385`; `get_page_content` `:522`; `get_page_text` `:603`; `native_click` `:692`; `get_element` `:918`; `wait_for_element` `:1397`; `wait_for_text` `:1423`; `handleGetCleanContent` `:1861` | DOM only. Either world. |
| `intercept_requests` `:1223`; `get_intercepted_requests` `:1266`; `clear_intercepted_requests` `:1279`; `mock_endpoint` `:1323`; `clear_mocks` `:1350` | Patch or read the page's own `window.fetch`, `XMLHttpRequest`, `window.__tethernet*`. Must be `MAIN`. |
| `replay_request` `:1298` | Plain `fetch`. Either world, if T2 confirms cookies in USER_SCRIPT. Pin to `MAIN` to keep today's behaviour. |
| `checkPageWorldAccess` `:212`; `capture_console` `:1105`; `capture_errors` `:1130`; `capture_websocket` `:1372` | Inject an inline `<script>` element. Strict CSP blocks that element in any world. Out of scope; `checkPageWorldAccess` keeps reporting it. A later change could run their page scripts directly in `MAIN` via `userScripts.execute`. |

`get_page_content` (`:522`) uses `force: true` and returns the full HTML. Result size
limits on the new path are covered by T6.

---

## 3. Phase 3 (optional, MCP server only): `file` + `args`

Purpose: large site scripts never pass through Claude's context.

- `src/mcp/tools.ts:597-645`: add optional `file` (absolute path to a `.js` file on
  the machine running the MCP server) and `args` (JSON object). Exactly one of
  `code` or `file` is required.
- `src/mcp/handlers.ts:1054-1063`: when `file` is set, read it with `fs.readFile`,
  require that it evaluates to a function expression, and send
  `script: '(' + text + ')(' + JSON.stringify(args ?? null) + ')'`. The tool result
  carries only the script's return value, never the file text.
- No extension change. The extension receives an ordinary code string.
  `js[].file` in `userScripts.execute` is not usable here: it reads only files
  inside the extension package.
- Path policy (decision needed): accept any absolute path, or restrict to a
  configured directory. Proposal: any absolute path, since the server already runs
  as the user and the code comes from the user's own session.
- `TETHERWEB_DEBUG_LOG=1` logs tool arguments. With `file`, only the path and
  `args` are logged, not the script.
- Tests in `src/mcp/handlers.test.ts`: file read, `args` interpolation, missing
  file error, `code` and `file` both set.
- Works with or without Phases 1-2; it inherits whichever path the extension uses.

---

## 4. Risks

**R1. Permission prompt on update.** D2 lists no warning for `"userScripts"`, and
Chrome disables an updated extension only when the update adds a new warning. So
existing users should get the update silently, with the toggle **off**. Until they
flip it, nothing changes for them (fallback path). Confirm on a real update from the
store build before release (T9). **UNVERIFIED** in practice.

**R2. Chrome Web Store review.**
- D3 names the User Scripts API as a permitted route for remote logic. That fits
  tethernet better than today's `eval` of strings from localhost, which D3 lists
  as an example violation.
- Keeping the `eval` fallback leaves that path in the package. A reviewer may still
  question it. Decision D-D: keep it (works for users without the toggle), or drop
  it from store builds (cleaner review, but `execute_script` stops working until
  the toggle is on). Proposal: keep it, documented in `SUBMISSION_NOTES.md`.
- D1 says the API is for code "provided by the user". Tethernet's code comes from
  the user's local session. Review outcome is **UNVERIFIED**.
- Packaging: `docs/` is not in `.gitattributes` `export-ignore`, so this plan would
  ship in the store zip unless excluded.

**R3. Behaviour differences between the worlds.**

| Aspect | Today (MAIN + `eval`) | `userScripts` USER_SCRIPT | `userScripts` MAIN |
|---|---|---|---|
| Page CSP | Blocks `eval` on strict sites | Exempt (D1) | UNVERIFIED (T3) |
| Page JS globals (`window.__NEXT_DATA__`, React expandos on DOM nodes, patched `fetch`) | Visible | Not visible; separate JS globals, shared DOM | Visible |
| Patching `window.fetch` / XHR | Affects page | Affects only the user-script world | Affects page |
| `eval` / `new Function` inside the script | Allowed if page CSP allows | Blocked by the world's default CSP unless `configureWorld` relaxes it | Page CSP |
| Top-level declarations | Function-local | Global; `wrap()` limits `let`/`const` | Global; same |
| Persistence of `window.x` between calls | Yes | UNVERIFIED (T5) | Yes |
| Same-origin `fetch` cookies | Yes | UNVERIFIED (T2) | Yes |
| Return serialization | `scripting` result rules | UNVERIFIED (T6) | UNVERIFIED (T6) |
| Error reporting | `__tethernet_error` value | `InjectionResult.error` or thrown, UNVERIFIED (T7) | Same |
| `tref_N` handles | Not reachable (they live in content.js ISOLATED world, `content.js:45-47`) | Not reachable | Not reachable |

**R4. Two code paths.** Users with the toggle off keep today's behaviour. Bugs may
show on one path only; the test plan runs both.

**R5. Chrome versions.** Chrome 120-134 has no `execute`; those users stay on the
fallback. No `minimum_chrome_version` bump is proposed.

---

## 5. Test plan

Setup: load unpacked, connect, note the Chrome version from `navigator.userAgent`.
Two sites: **chatgpt.com** (strict CSP, no `'unsafe-eval'`) and **a site with no CSP
header**, for example `https://example.com` (confirm its headers first with
`capture_network`). Run every case on both sites, in three states: toggle off,
toggle on with `USER_SCRIPT`, toggle on with `MAIN`.

Live tests to settle the UNVERIFIED rows (run first, before writing code, from a
scratch extension or the service-worker console):

| # | Test | Expected / decides |
|---|---|---|
| T1 | `userScriptsState()` with toggle off, then on | `'off'` then `'on'` |
| T2 | USER_SCRIPT on chatgpt.com: `1+1`; then `fetch('/api/auth/session').then(r => r.status)` | `2`; `200` means same-origin cookies are sent |
| T3 | Same two in `MAIN` | Pass decides D-A |
| T4 | Run `const x = 1; x` twice through `wrap()`; also `var y = 1`, `function f(){}`, `{a: 1}`, `(() => 5)()` | No redeclaration error; note block-vs-literal behaviour |
| T5 | Call 1 sets `window.__t = 1`; call 2 reads it, per world | Persistence per world |
| T6 | Return `undefined`, `null`, `new Date()`, `new Map([[1,2]])`, `document.body`, a 200 KB string; send a 200 KB code string | Serialization and size behaviour |
| T7 | `throw new Error('x')`, `Promise.reject(new Error('x'))`, a syntax error | Where each error appears |
| T8 | `chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id })` from the service worker | Opens or is blocked |
| T9 | Install the current store build, update to a build with `"userScripts"` | No disable, no prompt |

Regression after implementation, both sites, all three states:

- `execute_script`: expression, IIFE, `async` IIFE returning a promise, rejected
  promise, `preview: true` and `force: true` on a >50 KB result, `frameId` on a page
  with an iframe.
- The SPA detection snippet from the server instructions (`handlers.ts:1586`) in
  `MAIN`.
- Every internal caller in the section 2 table: `dom_stats`, `get_dom_structure`,
  `get_page_content`, `get_page_text`, `get_element`, `native_click`,
  `wait_for_element`, `wait_for_text`, `get_clean_content` with `waitFor`,
  `intercept_requests` + `get_intercepted_requests` + `clear_intercepted_requests`,
  `mock_endpoint` + `clear_mocks`, `replay_request`, `browser_batch` with an
  `execute_script` step.
- `capture_console` / `capture_errors` / `capture_websocket`: unchanged; still
  refused on chatgpt.com by `checkPageWorldAccess`.
- Autorun: a `site:<domain>` record with one autorun script on each site; the
  script runs on load.
- Toggle off on chatgpt.com: `execute_script` fails with the toggle sentence.
  Toggle off on the non-CSP site: works, no extra text.
- `npm test` in tethernet-mcp; `node scripts/audit-tool-surface.mjs` in this repo.
- Phase 3: `file` + `args` with a script that returns `args`; confirm the tool
  result holds only the return value.

---

## 6. Phases and LOE

| Phase | Work | Repo | LOE |
|---|---|---|---|
| 0 | Live tests T1-T9; decisions D-A to D-D | both | 0.25 day |
| 1 | `userScriptsState`, `execute` branch, `wrap`, error mapping, autorun, manifest permission, toggle sentence in errors | extension | 0.5 day |
| 2 | `world` param, internal callers pinned to `MAIN` where needed, tool description, `get_connection_status` field, handshake field (if D-C), tests | tethernet-mcp (+ small extension part for D-C) | 0.5 day |
| 2b | Popup hint and onboarding step (only if approved) | extension | 0.25 day |
| 2c | `SUBMISSION_NOTES.md`, `store/chrome-listing.md` | extension | 0.25 day |
| R | Regression pass from section 5, both sites, three states | both | 0.5 day |
| 3 | Optional: `file` + `args` | tethernet-mcp | 0.25-0.5 day |
| | **Total without Phase 3** | | **about 2.25 days** |
| | **Total with Phase 3** | | **about 2.5-2.75 days** |

Excluded: release, version bump, store submission, and the ChatGPT scripts
themselves (exporter project).

---

## 7. Error reporting on the userScripts path (decided 2026-11-12)

Live test T7 (chatgpt.com, Chrome 156, toggle on, MAIN): a thrown error, a rejected
promise and a syntax error each came back from `userScripts.execute` as `result: null`
with no `InjectionResult.error`. The caller saw a successful `null`.

| Failure | Fix | Where |
|---|---|---|
| Thrown error | Code is wrapped in `try { … } catch (e) { ({ __tethernet_error: … }) }` instead of a bare block. The try block keeps `let`/`const` local and its completion value is the result. The `__tethernet_error` check now runs after both paths. Autorun gets the same catch around its function wrapper. | `service-worker.js` |
| Syntax error | The MCP server parses the code with `vm.Script` (parse only, never run) before sending. It is advisory: the script is sent regardless, because the server's Node V8 can be older than Chrome's and reject syntax Chrome accepts (for example `using` declarations). The SyntaxError is returned only when Node flagged one AND Chrome returned a null result. | `handlers.ts`, `execute_script` case |
| Rejected promise (Option B) | The server's own scripts no longer reject. `wait_for_element`, `wait_for_text` and `get_clean_content`'s `waitFor` resolve with `{ __tethernet_error: '<message>' }` on timeout or a missing selector. The extension turns that into a thrown error on both paths, so these tools still fail as errors. | `handlers.ts` |

Known gap after Option B: a caller's own script that returns a rejected promise still
comes back as `null` with the toggle on. The same applies to the async `capture_*`
scripts if one of them rejects. `replay_request` already catches inside its script.

Option A, not built: parse the caller's code with acorn in the server and rewrite the
last expression into `return await …` inside an async `try`. It covers every rejection,
at the cost of a new dependency and a code rewrite. Revisit if the gap above matters
in practice.

Tests: `handlers.test.ts` covers the syntax check (Node fails and Chrome empty, Node
fails and Chrome returns a value, a parseable script returning null) and asserts the
`wait_for_*` scripts contain no `reject(`.
