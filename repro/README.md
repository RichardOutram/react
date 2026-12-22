# Verified Bug Reproductions for `sebmck/one-update-path`

This branch adds **6 reproducible, verified regressions** found while auditing [`sebmck/react@sebmck/one-update-path`](https://github.com/sebmck/react/tree/sebmck/one-update-path) (`b214eaf6c`) against its exact merge base on `origin/main` (`b8346a23d`).

Every single issue below:
- **Passes 6/6** on `origin/main` (`b8346a23d`)
- **Fails 6/6** on `sebmck/one-update-path` (`b214eaf6c`)
- Reproduces in **both** React's Jest test harness (`packages/react-dom/src/__tests__/ReactOneUpdatePathAudit-test.js`) **and** real unmocked browser ESM builds (`repro/vendor/react-main.esm.js` vs `repro/vendor/react-fork.esm.js` using real 5ms React time-slicing).

---

## Quick Start

### 1. Interactive Side-by-Side Browser Demo
```bash
./repro/verify.sh --serve
# Open http://localhost:4173/repro/index.html
```
Runs both built browser ESM bundles (`origin/main` and `sebmck/one-update-path`) side-by-side live in the browser with expected vs actual DOM/events/traces and minimal code snippets.

### 2. One-Command CLI Verification (Jest + Real Browser ESM Bundles)
```bash
./repro/verify.sh
```
Or run only the real-scheduler ESM bundle check without checking out commits:
```bash
node repro/verify-bundles.mjs
```

---

## Summary of Verified Bugs

| # | Bug | Severity | File & Line | `origin/main` (`b8346a23d`) | `sebmck/one-update-path` (`b214eaf6c`) |
|---|---|---|---|---|---|
| **1** | Stale context tearing in resumed direct-added subtree | Correctness / UI Tearing | `packages/react-reconciler/src/ReactFiberPausedRender.js:732` | PASS (`<span>v2</span>`) | FAIL (`<span>v1</span>`) |
| **2** | Silently leaked `useEffect` cleanup on direct-removed subtree | Resource / Memory Leak | `packages/react-reconciler/src/ReactFiberPausedRender.js:1236` | PASS (`['mount', 'cleanup']`) | FAIL (`['mount']`) |
| **3** | Performance Track drops pure direct-update child renders | DevTools / Profiling | `packages/react-reconciler/src/ReactFiberCommitWork.js:3865` | PASS (`DirectChild` logged) | FAIL (`DirectChild` omitted) |
| **3b** | Performance Track `logEarlyMounts` drops direct-mounted `React.memo` & `ClassComponent` | DevTools / Profiling | `packages/react-reconciler/src/ReactFiberCommitWork.js:3798` | PASS (`MemoChild`, `ClassChild` logged) | FAIL (both omitted) |
| **4** | Uncaught commit-phase `TypeError` on `ClassComponent` render-phase `setState` | Fatal Runtime Crash | `packages/react-reconciler/src/ReactFiberEarlyRender.js:526, 556` | PASS (`<span>1-1</span>`) | FAIL (`TypeError: Cannot read properties of undefined (reading 'queue')`) |
| **5** | Duplicate renders on direct-mount fallback with shared props object (`jsx-runtime`) | Wasted Renders / Broken Cache | `packages/react-reconciler/src/ReactFiberEarlyRender.js:376` | PASS (each rendered once) | FAIL (`Inner` and `CompB` rendered twice) |

---

## Detailed Root Causes & Suggested Fixes

### Bug 1 — Stale Context Tearing in Resumed Direct-Added Subtree
- **Location:** `packages/react-reconciler/src/ReactFiberPausedRender.js:732–736` (`markOutdatedReadsInTree`)
- **What happens:** A concurrent transition adds `<Consumer />` inside a host element via Direct Updates (`Added` entry), yields before a sibling finishes, an urgent commit updates `<Ctx.Provider value="v2" />` above a `React.memo` boundary, and the transition resumes. It commits `<span>v1</span>` instead of `<span>v2</span>`.
- **Why:** In `DirectUpdates`, `Added` entries store `[addedFiber, parent, null, Added, undefined]`. `markOutdatedReadsInTree` iterates `forEachDirectUpdate` and checks:
  ```js
  forEachDirectUpdate(node, (fiber, nextProps, work) => {
    if (work !== null && readsChangedContext(work, changedContexts)) {
      markChanged(root, fiber);
    }
  });
  ```
  Because `work` is always `null` for `Added` entries, the newly created subtree rooted at `fiber` is never traversed to check whether any descendant read one of `changedContexts`.
- **Suggested fix:** When `change === Added`, recursively inspect `fiber` and its descendants for `readsChangedContext(descendant, changedContexts)` (and `readsChangedStore`), and if any match, call `markChanged(root, parent)` / invalidate the direct-added entry so it re-renders against the updated context.

---

### Bug 2 — Silently Leaked `useEffect` Cleanup on Direct-Removed Subtree
- **Location:** `packages/react-reconciler/src/ReactFiberPausedRender.js:1236–1244` (`findOutdatedChildren`)
- **What happens:** A paused transition records `<Wrapper />` as `Removed` in `DirectUpdates` while `<Wrapper />` has no passive effects yet (so `workInProgress.flags` does not get `Passive`). While paused, an urgent commit mounts an `<EffectLeaf />` with `useEffect` inside a descendant of `<Wrapper />`. When the transition resumes, the DOM nodes are removed, but `<EffectLeaf />`'s cleanup function never runs.
- **Why:** The urgent commit sets `changes.self` on `<EffectLeaf />` and `changes.below` on `<Wrapper />` — not `changes.self` on `<Wrapper />`. On resume, `findOutdatedChildren` checks only `changes.self > since`:
  ```js
  return (
    (changes !== undefined && changes.self > since) ||
    includesSomeLane(fiber.lanes | fiber.childLanes, renderLanes)
  );
  ```
  So `<Wrapper />`'s `Removed` entry is kept without adding `Passive` to `workInProgress.flags`, causing `commitDirectPassiveEffects` to be skipped completely.
- **Suggested fix:** For `Removed` entries in `takeOutdatedUpdates` / `findOutdatedChildren`, treat `changes.below > since` as outdated (or re-check `(getFlagsOfTree(removed) & PassiveStatic) !== NoFlags` / `getRemovalKind(removed)` on resume and propagate `Passive` to `workInProgress.flags`).

---

### Bug 3 & 3b — Component Performance Track Drops Direct-Updated & Direct-Mounted Components
- **Locations:**
  - `packages/react-reconciler/src/ReactFiberCommitWork.js:3861–3874` (`recursivelyTraversePassiveMountEffects`)
  - `packages/react-reconciler/src/ReactFiberCommitWork.js:3794–3813` (`logEarlyMounts`)
- **What happens:**
  1. **(Bug 3)** When a parent re-renders and all updated children take the Direct Updates path (no child fibers created), `DirectChild` is completely missing from Chrome DevTools Component Performance Track (`performance.measure` / `console.timeStamp`).
  2. **(Bug 3b)** When `logEarlyMounts` does run on direct-mounted subtrees, `React.memo` (`SimpleMemoComponent`), `React.forwardRef` (`ForwardRef`), and `ClassComponent` are never logged.
- **Why:**
  1. `logEarlyRenders(parentFiber, committedLanes)` sits inside `if (parentFiber.subtreeFlags & subtreeMask || (... && (parentFiber.alternate === null || parentFiber.alternate.child !== parentFiber.child)))`. For pure direct updates, `parentFiber.alternate.child === parentFiber.child` and `DirectUpdates` puts `Passive` on `parentFiber.flags` rather than `subtreeFlags`, so the `if` block is skipped entirely.
  2. `logEarlyMounts` explicitly filters `if (fiber.tag === FunctionComponent)` instead of covering `SimpleMemoComponent`, `ForwardRef`, and `ClassComponent` (or checking `isEarlyRenderedType(fiber)`).
- **Suggested fix:** Include `hasDirectUpdates(parentFiber)` in the `recursivelyTraversePassiveMountEffects` profiling condition (or call `logEarlyRenders` whenever profiling is enabled and `hasDirectUpdates(parentFiber)` is true), and broaden `logEarlyMounts` beyond `FunctionComponent` to match standard component tags.

---

### Bug 4 — Uncaught Commit-Phase `TypeError` on `ClassComponent` Render-Phase `setState`
- **Location:** `packages/react-reconciler/src/ReactFiberEarlyRender.js:523–532, 554–558` (`hasPendingUpdate`, `commitEarlyRender`)
- **What happens:** A `ClassComponent` updated via early render that calls `this.setState(...)` inside `render()` (a pattern React warns about in DEV but supports without crashing) throws an uncaught commit-phase crash:
  ```text
  TypeError: Cannot read properties of undefined (reading 'queue')
    at hasPendingUpdate (ReactFiberEarlyRender.js:526:14)
    at commitEarlyRender (ReactFiberEarlyRender.js:556:50)
  ```
  Because this throws mid-commit inside `commitMutationEffects`, it also wedges the root/runtime.
- **Why:** `commitEarlyRender` passes `permanent.memoizedState` into `hasPendingUpdate()`, assuming it is a `Hook` linked list (`hook.queue`, `hook.next`). On a `ClassComponent`, `permanent.memoizedState` is the user's `this.state` object, so `hook.next` is `undefined`, crashing on the second iteration of `while (hook !== null)`.
- **Suggested fix:** Guard `hasPendingUpdate` by tag — for `ClassComponent`, inspect `permanent.updateQueue` (e.g., `shared.pending !== null` / `firstBaseUpdate !== null`) instead of walking `permanent.memoizedState` as a hook list.

---

### Bug 5 — Duplicate Renders on Direct-Mount Fallback with Shared Props Object
- **Location:** `packages/react-reconciler/src/ReactFiberEarlyRender.js:371–388` (`takeMount`)
- **What happens:** When direct mounting encounters a sibling that requires a fiber (e.g. `<Suspense>`), it saves already-mounted components via `keepMounts(fiber)` and falls back to normal fiber mounting via `takeMount(element, ...)`. When multiple elements share the same props reference (common with hoisted empty/constant props via `react/jsx-runtime`), `Inner` and `CompB` render twice.
- **Why:** `mountedEarly` maps `element.props -> Array<Fiber>`, and `takeMount` calls `fibers.shift()` **before** verifying `fiber.elementType === element.type && fiber.key === element.key`. When `CompA` looks up `sharedProps`, `fibers` contains `[CompA, Inner, CompB]`; if the queue order doesn't match the next lookup (e.g., `Inner` vs `CompB` during top-down fiber mounting), `shift()` permanently drops the non-matching fiber from the cache.
- **Suggested fix:** Search `fibers` for the first entry matching `fiber.elementType === element.type && fiber.key === element.key` and `splice(i, 1)` only on a match (leaving non-matching fibers in the array for their real owners).

---

## Files Added on This Branch

- `packages/react-dom/src/__tests__/ReactOneUpdatePathAudit-test.js` — Jest repro suite (6 tests)
- `repro/scenarios.js` — Shared real-scheduler repro scenarios (no mock scheduler)
- `repro/index.html` — Interactive side-by-side browser demo
- `repro/verify.sh` — One-command CLI verifier (`./repro/verify.sh` and `./repro/verify.sh --serve`)
- `repro/verify-bundles.mjs` — Headless JSDOM runner for the real browser ESM bundles
- `repro/bundle-browser.cjs` — Zero-Java Rollup + `flow-remove-types` browser bundler
- `repro/vendor/react-main.esm.js` & `repro/vendor/react-fork.esm.js` — Prebuilt browser ESM bundles for side-by-side verification
- `repro/README.md` — This report
