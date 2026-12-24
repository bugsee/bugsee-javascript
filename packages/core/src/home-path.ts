// One definition of "a path inside someone's home directory". An absolute path OUTSIDE the application root (a global install, a
// sibling checkout, a vm.Script named by its path) names the account that runs the process; the part that does is replaced by `~`
// and the rest is kept (`/home/alice/tools/x.js` -> `~/tools/x.js`). Runtime-portable: the home directory is an argument.

import { MathMax } from '@bugsee/util';

// `/home/<user>`, removable media mounted under the user's name (`/media/<user>`), `/Users/<user>`, `/root`, and a Windows profile (`C:\Users\<user>`, `C:\Documents and Settings\<user>`), the last
// also spelled as a file URL path (`/C:/Users/<user>`). The user segment may hold `%20` (an encoded ES module url), so it is "anything up to a separator".
const HOME_PATTERNS = [
  /^\/(?:home|Users|var\/home|usr\/home|export\/home|media|run\/media)\/[^/]+/,
  /^\/(?:root|var\/root)(?=\/|$)/,
  // Windows is case-insensitive, and WSL mounts it under `/mnt/<drive>`.
  /^\/mnt\/[A-Za-z]\/users\/[^/]+/i,
  /^\/?[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/]+/i,
];

// A home that is not absolute (`HOME=.`) would match paths inside the application root.
const ABSOLUTE = /^(?:[\\/]|[A-Za-z]:[\\/])/;

const DRIVE_ONLY = /^[A-Za-z]:$/;

const DRIVE_PATH = /^\/?[A-Za-z]:[\\/]/;

/**
 * The separator-agnostic form of a path, for comparison: no leading `/` before a drive letter, and an ASCII-only fold of a drive path's case
 * (ASCII only, so the length never changes: callers slice the original by lengths measured here).
 */
function comparable(path: string): string {
  const unified = path.replace(/\\/g, '/').replace(/^\/(?=[A-Za-z]:\/)/, '');
  return DRIVE_PATH.test(path) ? unified.replace(/[A-Z]/g, (c) => c.toLowerCase()) : unified;
}

/** The text without its trailing `/`s (a loop: a `/\/+$/` regex is quadratic on a long run of slashes). */
function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 47) end -= 1;
  return text.slice(0, end);
}

/** `home` as a file URL spells it: each segment percent-encoded (an ES module frame outside the application root keeps the encoded url). */
function encodedForm(home: string): string {
  // `encodeURI` leaves `~` alone, Node's file-URL encoding writes it `%7E` (`D:\\PROGRA~1`).
  const encoded = encodeURI(home).replace(/[?#~]/g, (c) =>
    c === '?' ? '%3F' : c === '#' ? '%23' : '%7E',
  );
  // `own` is folded when it is a drive path, hex digits of the escapes included.
  return DRIVE_PATH.test(home) ? encoded.replace(/[A-Z]/g, (c) => c.toLowerCase()) : encoded;
}

/**
 * The path with its home-directory prefix replaced by `~` (anything else, including a relative path, a `node_modules/` cut and a URL, is
 * returned as is). `homeDir`, when given, is also treated as a home (the process's own, which need not follow a convention); several may be
 * given (a home and its realpath) and are weighed together with the built-in layouts in ONE pass, the longest prefix winning.
 */
export function redactHomePath(path: string, homeDir?: string | readonly string[]): string {
  // The longest home prefix wins: a home that is itself a parent of user folders (`HOME=/home`) must not hide the `/home/<user>` below it,
  // and a realpath home must not lose to a shorter built-in layout it lies under (`/media/data/alice` under `/media/<user>`).
  let consumed = 0;
  const own = comparable(path);
  const lead = path.length - own.length; // a dropped leading `/`
  for (const dir of typeof homeDir === 'string' ? [homeDir] : (homeDir ?? [])) {
    if (!ABSOLUTE.test(dir)) continue;
    const unified = trimTrailingSlashes(comparable(dir));
    // A bare drive (`C:\`) or nothing (`/`) is a root, not a home: it would rewrite every path.
    if (unified === '' || DRIVE_ONLY.test(unified)) continue;
    // The home as written, and as a file URL spells it (`John%20Smith`, `svc%23x`).
    for (const home of [unified, encodedForm(unified)]) {
      if (own === home || own.startsWith(`${home}/`))
        consumed = MathMax(consumed, home.length + lead);
    }
  }
  for (const pattern of HOME_PATTERNS) {
    const match = pattern.exec(path);
    if (match !== null) consumed = MathMax(consumed, match[0].length);
  }
  return consumed === 0 ? path : `~${path.slice(consumed)}`;
}
