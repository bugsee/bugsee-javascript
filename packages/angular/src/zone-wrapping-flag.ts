// MUST be imported before `zone.js`: zone.js reads this flag once, while it loads. A static import is evaluated before the importing
// module's own body, so the assignment cannot live in the test file itself.
(globalThis as Record<string, unknown>).__zone_symbol__DISABLE_WRAPPING_UNCAUGHT_PROMISE_REJECTION =
  false;
