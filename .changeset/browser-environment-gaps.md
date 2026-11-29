---
'@bugsee/browser': minor
---

The browser environment now carries what the browser can say about itself. `hardware.screen` (`width`, `height`, `scale`) replaces `screen_width`/`screen_height`/`pixel_ratio`, which the appserver never declared and dropped. UA-CH gives the real OS and browser version (the user agent is frozen), `hardware.arch`, Android `hardware.model` and `hardware.form_factors`; `navigator.languages` fills `platform.locale_extended_info`; `browser.user_agent`, `automated`, `cookies_enabled`, `secure_context`, `standalone` and `hardware.max_touch_points` are new. New opt-in launch options: `capturePermissions` (`app.permissions`, read-only, never prompts) and `captureGpu` (`hardware.gpu` from WebGPU). An unidentifiable browser is now `{type: 'unknown', user_agent}` instead of an absent block. Needs the appserver environment schema change deployed first, or the new keys are dropped.
