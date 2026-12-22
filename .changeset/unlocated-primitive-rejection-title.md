---
'@bugsee/core': patch
---

A stackless `null`, `undefined`, boolean, number, bigint, symbol or blank-string reason (an unhandled `reject(null)`, `logException(0)`) that nothing could locate used to ship a marker frame `at null (<unknown>)`, so the issue was titled "Null at null (<unknown>)". The marker now describes itself: `at <thrown null> (<unlocated>)` (a blank string: `<thrown an empty string>`), so the title reads "Null at <thrown null> (<unlocated>)". Grouping stays per value (equal values still share one location; `null`, `undefined`, `false` and `0` stay separate issues) and the `rejection.reason:<kind>` label is unchanged. A non-blank string, an object and any reason that already has a call-site or caller frame are unchanged. One-time effect: existing null/undefined/etc. issues regroup once under the new location signature.
