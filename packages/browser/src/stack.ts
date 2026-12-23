import { dataFrameSeparator, parseLocation, parseV8Stack, type StackFrame } from '@bugsee/core';

// Browser Error.stack parsing — the runtime-dispatching layer core/stack.ts anticipates. Chromium
// emits the V8 dialect (`at fn (loc)`, handled by core's parseV8Stack); Firefox (SpiderMonkey) and
// Safari (JavaScriptCore) emit `fn@loc` (or `@loc` for anonymous). Path scrubbing is single-sourced
// via core's parseLocation. Pure string work — the captured description is formatStack(parseStack(...)).

function parseAtSignFrame(line: string): StackFrame | undefined {
  // SpiderMonkey/JSC frame: "fn@location" or "@location". A function name almost never contains '@', so the
  // FIRST '@' separates the function from the location (a function name CAN hold one, `o["user@host"]`, so for a `data:` location, whose
  // body is a payload that must never be read as a function name, the separator is the first '@' that precedes it). Lines without '@'
  // (e.g. "[native code]") and an empty location are not frames.
  const dataAt = dataFrameSeparator(line);
  const at = dataAt >= 0 ? dataAt : line.indexOf('@');
  if (at === -1) {
    return undefined;
  }
  const location = line.slice(at + 1);
  // A frame's location ends in `:line:col` (or is Safari's `[native code]`). Without that it is header text that happens to contain an
  // `@` (`NotAllowedError: connect user@host:8080 failed`), which a header-only V8 stack puts on its one line.
  if (location !== '[native code]' && !/:\d+:\d+$/.test(location)) {
    return undefined;
  }
  const frame = parseLocation(location);
  const fn = line.slice(0, at);
  if (fn !== '') {
    frame.function = fn;
  }
  return frame;
}

/**
 * Parse a browser `Error.stack` into path-scrubbed frames, dispatching by engine dialect: V8/Chromium
 * (`at fn (loc)`) via core's parseV8Stack, else SpiderMonkey/JavaScriptCore (`fn@loc`) via the
 * @-parser. Returns `[]` when no frames are recognized.
 */
export function parseStack(stack: string): StackFrame[] {
  const lines = stack
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  // A V8 frame line starts with "at " (with the space); the @-dialects never do.
  if (lines.some((line) => line.startsWith('at '))) {
    return parseV8Stack(stack);
  }
  const frames: StackFrame[] = [];
  for (const line of lines) {
    const frame = parseAtSignFrame(line);
    if (frame !== undefined) {
      frames.push(frame);
    }
  }
  return frames;
}
