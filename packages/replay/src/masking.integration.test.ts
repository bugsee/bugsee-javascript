// @vitest-environment jsdom

import { type CaptureProvider, type CaptureProviderInit, latchSensitiveInput } from '@bugsee/core';
import { record } from '@bugsee/rrweb';
import { afterEach, describe, expect, it } from 'vitest';
import { type ReplayMaskingOptions, resolveReplayMaskingOptions } from './masking';
import { createReplayCaptureProvider, RECORDER_PERFORMANCE } from './recorder';
import { type ReplayClientLike, type ReplayFileEncoders, registerReplay } from './register';

// The masking guarantees asserted against REAL rrweb over a REAL DOM.
//
// Every masking test in this package used to assert the RESOLVER'S RETURN VALUE ("maskInputOptions equals
// {password:true}") and the recorder tests drove a FAKE `record`. That is why three fail-open defects
// survived a suite at 100% coverage: rrweb never consults `maskInputOptions` on the unmask path, so a
// property of the config object says nothing about what is serialized.
//
// These tests read the bytes rrweb actually emits. A guarantee that cannot be observed here is not a
// guarantee.

const SNAPSHOT_EVENT = 2; // rrweb EventType.FullSnapshot

interface Driven {
  json: string;
  events: Array<{ type: number }>;
}

/** Record `html` through the REAL rrweb with the REAL resolved masking, and return what it emitted. */
async function drive(
  html: string,
  options: ReplayMaskingOptions = {},
  act?: () => void,
  /** Runs after the markup is in place and BEFORE recording starts (so the full snapshot sees it). */
  prepare?: () => void,
): Promise<Driven> {
  document.body.innerHTML = html;
  prepare?.();
  const events: Array<{ type: number }> = [];
  const stop = record({
    ...resolveReplayMaskingOptions(options),
    ...RECORDER_PERFORMANCE, // as the SDK records (sliced-recording.integration.test.ts drives the slicing itself)
    emit: (event: unknown) => events.push(event as { type: number }),
  } as never);
  act?.();
  await new Promise((resolve) => setTimeout(resolve, 30));
  stop?.();
  const json = JSON.stringify(events);

  // ANTI-VACUITY GUARD, applied to every test that uses this harness.
  //
  // Almost every assertion in this file is `expect(json).not.toContain(secret)`, and an EMPTY payload
  // satisfies that perfectly. Mutation testing proved the risk was live rather than theoretical: gutting the
  // capture (`blockSelector: '*'`) left three of the tests added in 3eb7fa2 still passing against a
  // payload containing nothing at all. They were covered only by positive assertions living in other
  // tests, which is coverage by luck — the canary and the test that needs it must not be separable.
  //
  // Asserting here rather than per-test means a test cannot be written without it. A full snapshot is
  // always emitted, and the driven markup always yields a serialized element, so both hold for every
  // caller regardless of the masking options under test.
  expect(
    events.some((event) => event.type === SNAPSHOT_EVENT),
    'no snapshot emitted',
  ).toBe(true);
  expect(json.includes('"tagName"'), 'snapshot serialized no elements').toBe(true);
  return { json, events };
}

/** Type into an input the way a user does, so the LIVE input observer path runs (not just the snapshot). */
const typeInto = (selector: string, value: string) => () => {
  const el = document.querySelector(selector) as HTMLInputElement;
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('the password / sensitive-input floor is genuinely non-overridable', () => {
  it('masks a password input at defaults (control)', async () => {
    const { json } = await drive('<input type="password" value="PWSECRET">');
    expect(json).not.toContain('PWSECRET');
  });

  it('masks a hidden (CSRF / anti-forgery) input even with maskAllInputs:false', async () => {
    const { json } = await drive(
      '<input type="hidden" name="csrf" value="CSRFSECRET"><input type="text" value="VISIBLE_TEXT">',
      {
        maskAllInputs: false,
      },
    );
    // control: the opt-out is in effect (a plain text input is recorded), so the absence is the floor
    expect(json).toContain('VISIBLE_TEXT');
    expect(json).not.toContain('CSRFSECRET');
  });

  // `hidden` is in the shared sensitive definition, so the input un-mask guard excludes it too: rrweb
  // returns an input's raw value as soon as the un-mask selector matches, BEFORE `maskInputOptions` is read,
  // so the `hidden: true` floor alone did not hold against an explicit mark on the field.
  it.each([
    ['`.bugsee-unmask`', 'class="bugsee-unmask"', {}],
    ['`[data-bugsee-unmask]`', 'data-bugsee-unmask', {}],
    [
      '`.bugsee-unmask` with maskAllInputs:false',
      'class="bugsee-unmask"',
      { maskAllInputs: false },
    ],
  ])('masks a hidden (CSRF) input marked %s', async (_label, mark, options) => {
    const { json } = await drive(
      `<input type="hidden" ${mark} name="csrf" value="CSRFSECRET"><input type="text" ${mark} value="VISIBLE_TEXT">`,
      options,
    );
    // control: the same mark on a text input IS honoured, so the absence is the sensitive guard
    expect(json).toContain('VISIBLE_TEXT');
    expect(json).not.toContain('CSRFSECRET');
  });

  // A cleared <textarea> serializes its CHILD text: the server-rendered default, never what the page shows
  // (rrweb skips the children whenever it records a live `value`). The vendored recorder drops a stale
  // `value` attribute on a cleared field (P5a), which also un-suppressed the children of a
  // `<textarea value="...">`; without the attribute they were always serialized. Either way the default
  // leaked whenever text masking was off, so replay masks textarea text unconditionally.
  it.each([
    [
      'with a `value` attribute',
      '<textarea id="ta" value="ATTR_DEFAULT">TEXTAREA_SECRET</textarea>',
      {},
    ],
    ['without a `value` attribute', '<textarea id="ta">TEXTAREA_SECRET</textarea>', {}],
    [
      'marked `.bugsee-unmask`',
      '<textarea id="ta" class="bugsee-unmask">TEXTAREA_SECRET</textarea>',
      {},
    ],
    [
      'under maskAllInputs:false',
      '<textarea id="ta">TEXTAREA_SECRET</textarea>',
      { maskAllInputs: false },
    ],
  ])('does not replay the default text of a cleared textarea %s (maskAllText:false)', async (_l, html, extra) => {
    const { json } = await drive(
      `${html}<p>VISIBLE_P</p>`,
      { maskAllText: false, ...extra },
      undefined,
      () => {
        (document.getElementById('ta') as HTMLTextAreaElement).value = '';
      },
    );
    // control: text masking IS off (the paragraph is recorded), so the absence is the textarea rule
    expect(json).toContain('VISIBLE_P');
    expect(json).not.toContain('TEXTAREA_SECRET');
  });

  it("still records a textarea's live value when inputs are not masked (control)", async () => {
    const { json } = await drive(
      '<textarea id="ta">OLD_DEFAULT</textarea>',
      { maskAllText: false, maskAllInputs: false },
      undefined,
      () => {
        (document.getElementById('ta') as HTMLTextAreaElement).value = 'TYPED_VALUE';
      },
    );
    expect(json).toContain('TYPED_VALUE');
  });

  it('masks a password input marked `.bugsee-unmask`', async () => {
    // The documented invariant: "Password inputs are ALWAYS masked — never unmaskable". rrweb checks the
    // unmask selector FIRST and short-circuits the whole masking call, so reusing the text unmask selector
    // for inputs silently voided the floor (reproduced verbatim before this fix).
    const { json } = await drive('<input type="password" class="bugsee-unmask" value="PWSECRET">');
    expect(json).not.toContain('PWSECRET');
  });

  it('masks a password input marked `[data-bugsee-unmask]`', async () => {
    const { json } = await drive('<input type="password" data-bugsee-unmask value="PWSECRET">');
    expect(json).not.toContain('PWSECRET');
  });

  it('masks a password input when the caller un-masks EVERYTHING with `*`', async () => {
    const { json } = await drive('<input type="password" value="PWSECRET">', {
      unmaskTextSelector: '*',
    });
    expect(json).not.toContain('PWSECRET');
  });

  it('masks a `.bugsee-unmask` password through a show/hide reveal toggle', async () => {
    // The real widget starts as `type=password` and flips to `text` to reveal. The guard covers the
    // snapshot, and rrweb emits only the attribute mutation on the flip — never the value — so the reveal
    // cannot leak it either.
    const { json } = await drive(
      '<input type="password" class="bugsee-unmask" id="pw" value="PWSECRET">',
      {},
      () => {
        document.querySelector('#pw')?.setAttribute('type', 'text');
      },
    );
    expect(json).not.toContain('PWSECRET');
  });

  it('masks a credit-card input marked `.bugsee-unmask`', async () => {
    const { json } = await drive(
      '<input type="text" autocomplete="cc-number" class="bugsee-unmask" value="4111111111111111">',
    );
    expect(json).not.toContain('4111111111111111');
  });

  it('masks a case-variant `type="PASSWORD"` marked `.bugsee-unmask`', async () => {
    const { json } = await drive('<input type="PASSWORD" class="bugsee-unmask" value="PWSECRET">');
    expect(json).not.toContain('PWSECRET');
  });

  it('masks a case-variant `autocomplete="CC-NUMBER"` marked `.bugsee-unmask`', async () => {
    // `type` is matched ASCII-case-insensitively by the HTML spec, so the previous test passes with or
    // without the selector's ` i` flag. `autocomplete` is NOT on that list (measured: `[autocomplete*="cc-"]`
    // does not match `CC-NUMBER`), so this is the case that actually pins the flag — and without it a
    // capitalised card field marked `.bugsee-unmask` ships a full PAN.
    const { json } = await drive(
      '<input type="text" autocomplete="CC-NUMBER" class="bugsee-unmask" value="4111111111111111">',
    );
    expect(json).not.toContain('4111111111111111');
  });

  // The show-password toggle, end to end (#770), against REAL rrweb through the provider. A toggle flips `type`
  // away from a sensitive value, which the live selectors then stop matching. The vendored rrweb remembers only ONE
  // such flip: it stamps `data-rr-is-password` when `type` leaves `password`, and it processes its pending records
  // around the snapshots it takes, so a password flip its observer saw was already safe. A `tel` or `hidden` field flipped to `text` was never
  // stamped, so a field marked `.bugsee-unmask` serialised its value at the next snapshot and in every later input
  // event. The provider now stamps EVERY flip away from a type the shared definition calls sensitive
  // (`sensitive-stamp.ts`). Only the `tel` / `hidden` rows DISCRIMINATE (the control below disables the stamp and
  // leaks); the `password` rows are regression guards that pass with or without it.
  describe('a revealed sensitive field (show-password toggle)', () => {
    const DISABLED = {
      target: {},
      observer: class {
        constructor() {
          throw new Error('stamp disabled for the control');
        }
      } as never,
    };

    /** Toggle the field, then (optionally) type into it, then take a fresh snapshot: everything recorded after the toggle. */
    const afterToggle = async (
      markup: string,
      opts: {
        masking?: ReplayMaskingOptions;
        stamp?: { target: object; observer: never };
        sameTask?: boolean;
        type?: string;
      } = {},
    ): Promise<string> => {
      document.body.innerHTML = markup;
      const entries: unknown[] = [];
      const provider = createReplayCaptureProvider({
        record: record as never,
        masking: resolveReplayMaskingOptions(opts.masking),
        ...(opts.stamp === undefined ? {} : { sensitiveStamp: opts.stamp }),
      });
      provider.init({
        captureAggregator: { addEntry: (e: unknown) => entries.push(e) },
      } as unknown as CaptureProviderInit);
      provider.start({} as never);
      const field = document.querySelector('input') as HTMLInputElement;
      await new Promise((resolve) => setTimeout(resolve, 20));
      const before = entries.length;
      field.type = opts.type ?? 'text'; // the toggle
      if (opts.sameTask !== true) await new Promise((resolve) => setTimeout(resolve, 20));
      if (opts.sameTask !== true) {
        // (a keystroke is its own task in a browser; the same-task case below is the snapshot racing the toggle)
        field.value += 'TYPEDSECRET';
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      provider.checkout(); // a fresh opening snapshot of the page as it is now
      await new Promise((resolve) => setTimeout(resolve, 20));
      const json = JSON.stringify(entries.slice(before));
      provider.stop();
      expect(json.includes('"tagName"'), 'no snapshot emitted').toBe(true);
      return json;
    };
    const FIELD = (type: string, value = 'PWSECRET') =>
      `<input type="${type}" class="bugsee-unmask" value="${value}">`;

    it.each([
      'password',
      'tel',
      'hidden',
    ])('does not record the value or typing of a %s field flipped to text, marked `.bugsee-unmask`', async (type) => {
      const json = await afterToggle(FIELD(type));
      expect(json).not.toContain('PWSECRET');
      expect(json).not.toContain('TYPEDSECRET');
    });

    it('CONTROL: without the stamp a `tel` field flipped to text IS recorded (the gap is real)', async () => {
      const json = await afterToggle(FIELD('tel'), { stamp: DISABLED });
      expect(json).toContain('PWSECRET');
    });

    it.each([
      'password',
      'tel',
      'hidden',
    ])('holds for a %s flip and a snapshot in the same task, before any observer ran', async (type) => {
      const json = await afterToggle(FIELD(type), { sameTask: true });
      expect(json).not.toContain('PWSECRET');
    });

    it('holds at maskAllInputs:false', async () => {
      const json = await afterToggle(FIELD('tel'), { masking: { maskAllInputs: false } });
      expect(json).not.toContain('PWSECRET');
      expect(json).not.toContain('TYPEDSECRET');
    });

    it('survives text -> tel -> text (a type rrweb never stamps)', async () => {
      document.body.innerHTML = FIELD('text');
      const field = document.querySelector('input') as HTMLInputElement;
      const entries: unknown[] = [];
      const provider = createReplayCaptureProvider({
        record: record as never,
        masking: resolveReplayMaskingOptions(),
      });
      provider.init({
        captureAggregator: { addEntry: (e: unknown) => entries.push(e) },
      } as unknown as CaptureProviderInit);
      provider.start({} as never);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const before = entries.length; // the opening snapshot legitimately holds the plain `text` field
      field.type = 'tel';
      field.type = 'text';
      await new Promise((resolve) => setTimeout(resolve, 20));
      provider.checkout();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const json = JSON.stringify(entries.slice(before));
      provider.stop();
      expect(json).not.toContain('PWSECRET');
    });

    it("holds for rrweb's own static-interval checkout, taken right after an event emitted in the flip's task", async () => {
      document.body.innerHTML = `${FIELD('tel')}`;
      const entries: unknown[] = [];
      const provider = createReplayCaptureProvider({
        record: record as never,
        masking: resolveReplayMaskingOptions(),
        checkoutEveryNms: 1, // no adaptive option: rrweb itself decides when to checkout
      });
      provider.init({
        captureAggregator: { addEntry: (e: unknown) => entries.push(e) },
      } as unknown as CaptureProviderInit);
      provider.start({} as never);
      const field = document.querySelector('input') as HTMLInputElement;
      await new Promise((resolve) => setTimeout(resolve, 20)); // the interval has passed
      const before = entries.length;
      field.type = 'text'; // the toggle ...
      field.focus(); // ... and, in the same task, an event rrweb emits synchronously: it checks the interval right after
      const json = JSON.stringify(entries.slice(before));
      provider.stop();
      expect(json.includes('"tagName"'), 'rrweb took no checkout').toBe(true);
      expect(json).not.toContain('PWSECRET');
    });

    // #782: a reveal the stamp's own observer never saw. Another source (the browser's document watch, running since launch) latched
    // the field; replay's lazy chunk starts after the flip, and its first snapshot must already carry the stamp.
    it('a reveal BEFORE the provider started: the opening snapshot does not hold the value (real rrweb), and the control leaks', async () => {
      const run = async (stamp?: { target: object; observer: never }): Promise<string> => {
        document.body.innerHTML = FIELD('text');
        const field = document.querySelector('input') as HTMLInputElement;
        latchSensitiveInput(field); // the browser watch saw `tel -> text` and latched it
        const entries: unknown[] = [];
        const provider = createReplayCaptureProvider({
          record: record as never,
          masking: resolveReplayMaskingOptions(),
          ...(stamp === undefined ? {} : { sensitiveStamp: stamp }),
        });
        provider.init({
          captureAggregator: { addEntry: (e: unknown) => entries.push(e) },
        } as unknown as CaptureProviderInit);
        provider.start({} as never);
        await new Promise((resolve) => setTimeout(resolve, 20));
        field.value += 'TYPEDSECRET';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        const json = JSON.stringify(entries);
        provider.stop();
        expect(json.includes('"tagName"'), 'no snapshot emitted').toBe(true);
        return json;
      };
      const leaked = await run(DISABLED);
      expect(leaked).toContain('PWSECRET'); // the control: without the start-up scan the gap is real
      const json = await run();
      expect(json).not.toContain('PWSECRET');
      expect(json).not.toContain('TYPEDSECRET');
    });

    it('a reveal between a stop and the next start does not leak into the new recording either', async () => {
      const run = async (stamp?: typeof DISABLED): Promise<string> => {
        document.body.innerHTML = FIELD('tel');
        const field = document.querySelector('input') as HTMLInputElement;
        const entries: unknown[] = [];
        const provider = createReplayCaptureProvider({
          record: record as never,
          masking: resolveReplayMaskingOptions(),
          ...(stamp === undefined ? {} : { sensitiveStamp: stamp }),
        });
        provider.init({
          captureAggregator: { addEntry: (e: unknown) => entries.push(e) },
        } as unknown as CaptureProviderInit);
        provider.start({} as never);
        await new Promise((resolve) => setTimeout(resolve, 20));
        provider.stop();
        field.type = 'text'; // while nothing of replay runs
        latchSensitiveInput(field); // the browser watch
        const before = entries.length;
        provider.start({} as never);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const json = JSON.stringify(entries.slice(before));
        provider.stop();
        expect(json.includes('"tagName"'), 'no snapshot emitted').toBe(true);
        return json;
      };
      expect(await run(DISABLED)).toContain('PWSECRET'); // the control: the gap is real without the scan
      expect(await run()).not.toContain('PWSECRET');
    });

    it('still records a field that was never sensitive (the stamp is surgical)', async () => {
      const json = await afterToggle(FIELD('search', 'VISIBLE_TEXT'), { type: 'text' });
      expect(json).toContain('VISIBLE_TEXT');
    });
  });

  it('masks a multi-token `autocomplete="webauthn one-time-code"` marked `.bugsee-unmask`', async () => {
    // `autocomplete` is a TOKEN LIST. The matcher used `=` (exact value), so any OTP field that also
    // declares `webauthn` — the documented pairing for WebAuthn-assisted autofill — was not on the floor
    // and `.bugsee-unmask` lifted it. `~=` is the token-list operator and matches a strict superset.
    const { json } = await drive(
      '<input type="text" autocomplete="webauthn one-time-code" class="bugsee-unmask" value="123456">',
    );
    // whole-number match: the events carry real wall-clock timestamps that can contain these digits (#676)
    expect(json).not.toMatch(/\b123456\b/);
  });

  it('STILL un-masks a benign input marked `.bugsee-unmask` — the escape hatch survives', async () => {
    // The floor must be surgical: closing it by refusing to un-mask anything would be a different product.
    const { json } = await drive('<input type="text" class="bugsee-unmask" value="SEARCHTERM">');
    expect(json).toContain('SEARCHTERM');
  });

  // The escape hatch used to cover the SNAPSHOT only: the fork's live input observer ignored the un-mask
  // selector, so what a user TYPED into a `.bugsee-unmask` input was recorded masked. Fork bundle
  // b8aaf209 resolves the value one way on every path.
  it('un-masks what the user TYPES into a benign `.bugsee-unmask` input, and only there', async () => {
    const { json } = await drive(
      '<input type="text" class="bugsee-unmask" id="open"><input type="text" id="closed">',
      {},
      () => {
        typeInto('#open', 'TYPEDTERM')();
        typeInto('#closed', 'HIDDENTERM')();
      },
    );
    expect(json).toContain('TYPEDTERM');
    expect(json).not.toContain('HIDDENTERM');
  });
});

describe('the sensitive floor holds on the LIVE input path too, with maskAllInputs off', () => {
  // This block previously covered ONLY `tel` and `password` —
  // the two categories that happened to work — while the module header claimed a floor "no option and no
  // DOM marking can lift". `maskInputOptions` is keyed by input TYPE, so it cannot name a field declared
  // sensitive by `autocomplete`, and the fork's live observer gates on that map alone. Those values were
  // emitted RAW. The fix is to stop recording their input events at all (the ignore set).
  const sensitive: Array<[string, string, string]> = [
    ['type=password', '<input type="password" id="f">', 'PWSECRET'],
    ['type=tel', '<input type="tel" id="f">', '5558675309'],
    [
      'autocomplete=cc-number',
      '<input type="text" autocomplete="cc-number" id="f">',
      '4111111111111111',
    ],
    [
      'autocomplete=one-time-code',
      '<input type="text" autocomplete="one-time-code" id="f">',
      '123456',
    ],
    [
      'autocomplete=current-password',
      '<input type="text" autocomplete="current-password" id="f">',
      'PWSECRET',
    ],
    [
      'autocomplete=new-password',
      '<input type="text" autocomplete="new-password" id="f">',
      'PWSECRET',
    ],
    [
      'multi-token autocomplete',
      '<input type="text" autocomplete="section-b shipping cc-number" id="f">',
      '4111111111111111',
    ],
    [
      // The multi-token case above uses `cc-`, matched with `*=`, so it passed whatever the OTHER matchers
      // did. `one-time-code` was matched with `=` — EXACT value — and `autocomplete` is a TOKEN LIST:
      // `webauthn one-time-code` is spec-valid and is what you write for WebAuthn-assisted OTP autofill.
      // It fell outside the floor entirely, so `.bugsee-unmask` could lift it.
      'multi-token autocomplete with one-time-code',
      '<input type="text" autocomplete="webauthn one-time-code" id="f">',
      '123456',
    ],
  ];

  for (const [label, html, secret] of sensitive) {
    it(`masks a ${label} value typed by the user`, async () => {
      const { json } = await drive(html, { maskAllInputs: false }, () => typeInto('#f', secret)());
      expect(json).not.toContain(secret);
    });
  }

  it('masks a `type=tel` value already present in the snapshot', async () => {
    const { json } = await drive('<input type="tel" value="5558675309">', {
      maskAllInputs: false,
    });
    expect(json).not.toContain('5558675309');
  });

  it('still records a BENIGN input’s typing when maskAllInputs is off', async () => {
    // The floor must stay surgical: ignoring every input would be a different product.
    const { json } = await drive('<input type="text" id="f">', { maskAllInputs: false }, () =>
      typeInto('#f', 'SEARCHTERM')(),
    );
    expect(json).toContain('SEARCHTERM');
  });
});

describe('attribute masking is fail-CLOSED — an allowlist, not an 11-entry denylist', () => {
  it('masks `data-*` attributes carrying user identity at DEFAULT settings', async () => {
    // The highest-reach hole in the package: no opt-out, no misconfiguration, no unusual markup needed.
    const { json } = await drive(
      '<div data-user-email="victim@example.com" data-customer-name="Jane Doe">x</div>',
    );
    expect(json).not.toContain('victim@example.com');
    expect(json).not.toContain('Jane Doe');
  });

  it('masks `<meta content>`', async () => {
    const { json } = await drive('<meta name="x" content="ACCOUNTSECRETMETA">');
    expect(json).not.toContain('ACCOUNTSECRETMETA');
  });

  it('masks an arbitrary custom attribute nobody could have enumerated', async () => {
    const { json } = await drive('<div x-account-ref="CUSTOMSECRET">x</div>');
    expect(json).not.toContain('CUSTOMSECRET');
  });

  it('still masks the attributes the old denylist covered', async () => {
    const { json } = await drive(
      '<input title="TITLESECRET" alt="ALTSECRET" placeholder="PHSECRET" aria-label="ARIASECRET">',
    );
    for (const secret of ['TITLESECRET', 'ALTSECRET', 'PHSECRET', 'ARIASECRET']) {
      expect(json, secret).not.toContain(secret);
    }
  });

  it('URL attributes reach the masker absolute (fork P19), and replay keeps them', async () => {
    // Before P19 the recorder resolved `href`/`src`/… on its own path and never called `maskAttributeFn` for them
    // (this test asserted that gap). Now every attribute reaches it, after the URL is made absolute, so the
    // allowlist must pass them or replay would request `****` from the viewer's origin.
    const seen: Array<[string, string]> = [];
    document.body.innerHTML =
      '<a href="/reset?x=1" data-x="Y">go</a><table background="bg.png"><tr><td background="/td.png">c</td></tr></table>' +
      '<object data="doc.pdf"></object>';
    const stop = record({
      ...resolveReplayMaskingOptions(),
      maskAttributeFn: (key: string, value: string) => {
        seen.push([key, value]);
        return value;
      },
      emit: () => {},
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 30));
    stop?.();
    const keys = seen.map(([key]) => key);
    expect(keys).toContain('data-x');
    expect(keys).toEqual(expect.arrayContaining(['href', 'background', 'data']));
    const origin = window.location.origin;
    expect(seen).toContainEqual(['href', `${origin}/reset?x=1`]);
    expect(seen).toContainEqual(['background', `${origin}/td.png`]);
  });

  it('keeps `background` on a table cell and `data` on an `<object>`, masks `data` elsewhere', async () => {
    const { json } = await drive(
      '<table><tr><td background="/cell-bg.png">c</td></tr></table><object data="/doc.pdf"></object>' +
        '<x-card data="CARDSECRET">x</x-card>',
      { blockAllMedia: false },
    );
    expect(json).toContain('/cell-bg.png');
    expect(json).toContain('/doc.pdf');
    expect(json).not.toContain('CARDSECRET');
  });

  it('leaves rendering-critical attributes untouched, so replay still renders', async () => {
    const { json } = await drive(
      '<div class="card wide" id="main" style="color:red" dir="ltr">' +
        '<input type="checkbox" checked disabled>' +
        '<table><tr><td colspan="3">x</td></tr></table></div>',
    );
    for (const structural of ['card wide', 'main', 'color:red', 'ltr', 'colspan']) {
      expect(json, structural).toContain(structural);
    }
  });

  it('leaves `display`/`visibility` untouched — masking them makes hidden content VISIBLE', async () => {
    // `display="none"` masked to `****` is invalid, so it renders as UNSET: SVG the app deliberately hid
    // became visible in the replay. A privacy failure produced by a privacy fix.
    const { json } = await drive(
      '<svg viewBox="0 0 8 8"><g display="none" visibility="hidden"><path d="M1 1 L2 2"/></g></svg>',
      { blockAllMedia: false },
    );
    expect(json).toContain('"display":"none"');
    expect(json).toContain('"visibility":"hidden"');
  });

  it('leaves UI-STATE attributes untouched, so a modern app still replays styled', async () => {
    // `data-state`/`data-theme`/`aria-expanded` are CSS/Tailwind variant selectors (Radix, shadcn,
    // next-themes, headless UI). Masking them broke open/closed, active-nav, tab selection and whole-palette
    // theming for a DEFAULT install.
    const { json } = await drive(
      '<div data-theme="dark"><button aria-expanded="true" data-state="open" data-side="bottom">x</button></div>',
    );
    for (const kept of ['dark', 'true', 'open', 'bottom']) {
      expect(json, kept).toContain(kept);
    }
  });

  it('leaves SVG geometry untouched, so icons still draw', async () => {
    // Masking `d`/`viewBox` would silently destroy every icon (inline svg is recorded at defaults too — see below).
    const { json } = await drive(
      '<svg viewBox="0 0 24 24"><path d="M4 4 L8 8" fill="#abc"/></svg>',
      {
        blockAllMedia: false,
      },
    );
    for (const structural of ['0 0 24 24', 'M4 4 L8 8', '#abc']) {
      expect(json, structural).toContain(structural);
    }
  });

  it('records inline <svg> at DEFAULTS (children + geometry) while an SVG <image> stays blocked', async () => {
    const { json } = await drive(
      '<svg viewBox="0 0 24 24"><g><path d="M4 4 L8 8" fill="#abc"/></g>' +
        '<image href="data:image/png;base64,SECRETPIXELS" width="4" height="4"/></svg>',
    );
    for (const structural of ['0 0 24 24', 'M4 4 L8 8', '#abc']) {
      expect(json, structural).toContain(structural);
    }
    expect(json).not.toContain('SECRETPIXELS');
  });

  it('masks attributes on DESCENDANTS of a `.bugsee-mask` element', async () => {
    // `matches()` tests the marked element ALONE, so marking a container did nothing for the fields inside
    // it — which is how anyone would expect to use the mark, and how it reads in the docs. Every text-side
    // selector rrweb consumes is subtree-scoped; this one was not.
    const { json } = await drive(
      '<div class="bugsee-mask"><input data-ssn="123-45-6789" placeholder="SSNLABEL"></div>',
      { maskAllText: false },
    );
    expect(json).not.toContain('123-45-6789');
    expect(json).not.toContain('SSNLABEL');
  });

  it('lets `.bugsee-unmask` opt an attribute back in, nearest mark winning', async () => {
    // TEXT has an opt-out (`unmaskTextSelector`); attributes had none in either branch. Once the mark
    // became subtree-scoped, marking a container starred out every non-allowlisted attribute beneath it
    // with no way to re-admit one — previously you could simply not mark the child, and now you cannot.
    const { json } = await drive(
      '<div class="bugsee-mask"><input data-ssn="123-45-6789">' +
        '<span class="bugsee-unmask" title="KEEPMEPLEASE"></span></div>',
      { maskAllText: false },
    );
    expect(json).not.toContain('123-45-6789'); // still masked under the mark
    expect(json).toContain('KEEPMEPLEASE'); // opted back in
  });

  it('still leaves an UNMARKED element’s attributes alone with maskAllText off', async () => {
    // The narrower rule must stay narrow: `closest()` must not become "mask everything".
    const { json } = await drive('<div><input placeholder="SEARCHLABEL"></div>', {
      maskAllText: false,
    });
    expect(json).toContain('SEARCHLABEL');
  });

  it('leaves the Bugsee marker attributes intact — they drive masking itself', async () => {
    // Asserting on the marker's VALUE, not its name: the name is emitted either way, so a bare
    // `<div data-bugsee-mask>` (empty value) cannot distinguish "passed through" from "masked to ''".
    const { json } = await drive('<div data-bugsee-mask="strict">x</div>');
    expect(json).toContain('strict');
  });
});

describe('an invalid caller selector fails CLOSED and never reaches the DOM', () => {
  it('never emits a selector the DOM cannot parse — whatever the caller passes', async () => {
    // The property that matters here: rrweb's canvas manager calls its
    // block check from INSIDE the patch it installs on `HTMLCanvasElement.prototype.getContext`, and that
    // check is NOT wrapped — so a malformed selector reaching the joined string threw a DOMException out of
    // the host application's own `getContext('2d')` call, before the original method ran. Chart.js,
    // signature pads and PDF.js break outright. Every resolved selector being parseable makes that
    // unreachable at the source, which is why it is asserted as one property over all of them.
    for (const bad of ['div[', 'a:has(', '::', '[', '>', 'p((']) {
      const resolved = resolveReplayMaskingOptions({
        blockSelector: bad,
        maskTextSelector: bad,
        unmaskTextSelector: bad,
        unblockSelector: bad,
        ignoreSelector: bad,
      });
      for (const [field, selector] of Object.entries(resolved)) {
        if (typeof selector !== 'string' || selector === '') continue;
        expect(
          () => document.createDocumentFragment().querySelector(selector),
          `${field}: ${bad}`,
        ).not.toThrow();
      }
    }
  });

  it('resolves a parseable block selector for the canvas patch to consume', async () => {
    // SCOPE NOTE: the end-to-end `getContext` assertion this replaces was VACUOUS — jsdom's getContext never
    // throws (it emits a jsdomError, which also made this suite intermittently fail), and `recordCanvas` was
    // never enabled, so rrweb's canvas patch was never installed. It passed with every selector malformed.
    // The reachable property is the one asserted above: every resolved selector parses, which is what makes
    // the canvas patch's UNGUARDED `matches()` call unable to throw into the host's getContext. Asserting
    // the end-to-end behaviour needs a real browser; jsdom cannot.
    const resolved = resolveReplayMaskingOptions({ blockSelector: 'div[', blockAllCanvas: true });
    expect(() => document.createElement('div').matches(resolved.blockSelector)).not.toThrow();
    expect(resolved.blockSelector).toContain('canvas');
  });

  it('keeps media blocked when `blockSelector` is malformed', async () => {
    // One comma-joined string: a single malformed fragment made `matches()` throw for EVERY element, and
    // rrweb's bare `catch {}` returned "not blocked" — disabling blocking page-wide.
    const { json } = await drive('<img src="https://x.test/secret-photo.png">', {
      blockSelector: 'div[',
    });
    expect(json).not.toContain('secret-photo.png');
  });

  it('keeps text masked, and does NOT abort the snapshot, when `unmaskTextSelector` is malformed', async () => {
    // Here rrweb's `matches()` is NOT guarded: the SyntaxError escaped into the host page and aborted the
    // full snapshot, so replay silently produced an unusable stream.
    const { json, events } = await drive('<div>VISIBLESECRET</div>', {
      unmaskTextSelector: 'div[',
    });
    expect(events.some((e) => e.type === SNAPSHOT_EVENT)).toBe(true);
    expect(json).not.toContain('VISIBLESECRET');
  });

  it('keeps masking when `maskTextSelector` is malformed and maskAllText was turned off', async () => {
    // Dropping the fragment alone would fail OPEN here — the caller's masking intent would just vanish — so
    // an unparseable mask selector escalates back to masking everything.
    const { json } = await drive('<div>VISIBLESECRET</div>', {
      maskAllText: false,
      maskTextSelector: 'div[',
    });
    expect(json).not.toContain('VISIBLESECRET');
  });

  it('re-blocks all media when `blockSelector` is malformed and blockAllMedia was turned off', async () => {
    // The escalation only bites here. With blockAllMedia left at its default the built-in set already
    // covers the image, so a test at defaults passes whether or not the escalation exists.
    const { json } = await drive('<img src="https://x.test/secret-photo.png">', {
      blockAllMedia: false,
      blockSelector: 'div[',
    });
    expect(json).not.toContain('secret-photo.png');
  });

  it('re-masks all inputs when `ignoreSelector` is malformed and maskAllInputs was turned off', async () => {
    // `ignoreSelector` is an opt-IN privacy control too — it names inputs whose events must not be
    // recorded. If it cannot be parsed, the safe reading is that the caller wanted more privacy, not less.
    const { json } = await drive('<input value="INPUTSECRET">', {
      maskAllInputs: false,
      ignoreSelector: 'div[',
    });
    expect(json).not.toContain('INPUTSECRET');
  });

  it('reports the invalid selector instead of failing silently', async () => {
    const errors: unknown[] = [];
    resolveReplayMaskingOptions({ blockSelector: 'div[' }, { onError: (e) => errors.push(e) });
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('blockSelector');
  });
});

describe('masking cannot be downgraded by prototype pollution or a non-boolean', () => {
  afterEach(() => {
    for (const key of ['maskAllText', 'maskAllInputs', 'blockAllMedia']) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  });

  it('ignores a polluted `Object.prototype.maskAllText`', async () => {
    (Object.prototype as Record<string, unknown>).maskAllText = false;
    const { json } = await drive('<div>VISIBLESECRET</div>');
    expect(json).not.toContain('VISIBLESECRET');
  });

  it('ignores a polluted `Object.prototype.blockAllMedia`', async () => {
    (Object.prototype as Record<string, unknown>).blockAllMedia = false;
    const { json } = await drive('<img src="https://x.test/secret-photo.png">');
    expect(json).not.toContain('secret-photo.png');
  });

  it('ignores a falsy NON-boolean, which rrweb would otherwise read as "off"', async () => {
    const { json } = await drive('<div>VISIBLESECRET</div>', {
      maskAllText: 0 as unknown as boolean,
    });
    expect(json).not.toContain('VISIBLESECRET');
  });
});

// THE MUTUAL-MOCKING BLIND SPOT.
//
// Mutating `register.ts` to call `resolveReplayMaskingOptions({})` — i.e. DISCARDING every masking option
// the caller passed — was undetectable across @bugsee/browser's 208 tests, @bugsee/replay-canvas's 12, AND
// the e2e suite. Not because any suite is weak individually, but because each mocks the other side of this
// exact seam: `browser` mocks `@bugsee/replay`, and `replay` mocks `record`. Nothing ran the whole path.
//
// The consequence would be a PRIVACY failure of the worst kind — a customer sets `maskTextSelector` and the
// SDK records the text anyway, with every test green.
//
// These tests close it by running the real path end to end: `registerReplay` → the capture provider → the
// real rrweb → the bytes. No mock on either side.
describe('registerReplay carries the caller’s masking all the way to rrweb', () => {
  /** Drive `registerReplay` itself, capture what the provider hands rrweb, and record for real. */
  async function driveThroughRegister(
    html: string,
    options: Parameters<typeof registerReplay>[2] = {},
  ): Promise<string> {
    document.body.innerHTML = html;
    const events: unknown[] = [];
    let provider: CaptureProvider | undefined;
    const client: ReplayClientLike = {
      addCaptureProvider: (p) => {
        provider = p;
      },
    };
    const encoders: ReplayFileEncoders = {};
    // The REAL rrweb, injected only so the emitted events are observable — the masking options it receives
    // are whatever `registerReplay` decided, which is the thing under test.
    registerReplay(client, encoders, {
      ...options,
      record: ((config: Record<string, unknown>) =>
        record({ ...config, emit: (e: unknown) => events.push(e) } as never)) as never,
    });
    (provider as unknown as { start: (c: unknown, r: unknown) => void }).start(
      {} as never,
      () => {},
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    (provider as unknown as { stop: () => void }).stop();
    const json = JSON.stringify(events);
    // The same anti-vacuity guard the harness above applies: an empty payload satisfies every
    // `not.toContain` assertion perfectly.
    expect(json.includes('"tagName"'), 'snapshot serialized no elements').toBe(true);
    return json;
  }

  it('honours a caller’s unmaskTextSelector — the option the mutation discarded', async () => {
    // The discriminator had to be MEASURED rather than assumed. The default is fail-closed: all text is
    // masked and `data-*` attributes are stripped, so a caller's `maskTextSelector` or `blockSelector`
    // changes nothing observable — everything they would hide is hidden already. Probed on real rrweb:
    //   DEFAULT   ZONEMARK=false TEXT=false KEEPME=true
    //   BLOCKED   ZONEMARK=false TEXT=false KEEPME=true   ← indistinguishable from default
    //   UNMASKED  ZONEMARK=false TEXT=true  KEEPME=true   ← the one that differs
    // So the option that proves the caller's choices SURVIVE the journey is the one that loosens: if
    // `registerReplay` discards them, the text stays masked.
    const json = await driveThroughRegister('<div class="zone"><span>ZONE-TEXT</span></div>', {
      unmaskTextSelector: '.zone',
    });
    expect(json).toContain('ZONE-TEXT');
  });

  it('masks that same text when the caller asks for nothing — the control', () => {
    // The pair is the test. Without this, "contains ZONE-TEXT" would also pass against a pipeline that
    // masks nothing at all, which is the privacy failure rather than the functional one.
    return driveThroughRegister('<div class="zone"><span>ZONE-TEXT</span></div>').then((json) => {
      expect(json).not.toContain('ZONE-TEXT');
    });
  });

  it('still applies the default fail-closed masking through the real path — the canary', async () => {
    // A password is masked and a `.bugsee-unmask` element survives: the pipeline is alive and masking
    // correctly, so the two assertions above are about the CALLER'S options and nothing else.
    const json = await driveThroughRegister(
      '<input type="password" value="HUNTER2" /><p class="bugsee-unmask">KEEPME</p>',
    );
    expect(json).not.toContain('HUNTER2');
    expect(json).toContain('KEEPME');
  });
});

describe('URL attributes against REAL rrweb: key / code never reach the recording', () => {
  it('a keyed map image, embed, script and a code callback link are scrubbed in the snapshot and in later mutations', async () => {
    const events: unknown[] = [];
    document.body.innerHTML =
      '<img id="m" src="https://maps.googleapis.com/maps/api/staticmap?size=1x1&key=AIzaSECRETKEY1">' +
      '<iframe src="https://www.google.com/maps/embed/v1/place?key=AIzaSECRETKEY2&q=x"></iframe>' +
      '<script src="https://maps.googleapis.com/maps/api/js?key=AIzaSECRETKEY3"></script>' +
      '<a id="cb" href="/cb?code=SECRETCODE1&ok=1">go</a>';
    const { createReplayCaptureProvider } = await import('./recorder');
    const added: Array<{ data: unknown }> = [];
    const provider = createReplayCaptureProvider({
      record: (o) => record(o as never),
      masking: resolveReplayMaskingOptions({ blockAllMedia: false }),
    });
    provider.init({
      captureAggregator: { addEntry: (e: { data: unknown }) => added.push(e) },
    } as never);
    provider.start({} as never);
    document
      .getElementById('m')
      ?.setAttribute('src', 'https://maps.googleapis.com/maps/api/staticmap?key=AIzaSECRETKEY4');
    document.body.insertAdjacentHTML('beforeend', '<img src="/t.png?code=SECRETCODE2">');
    await new Promise((resolve) => setTimeout(resolve, 50));
    provider.stop();
    events.push(...added.map((e) => e.data));
    const json = JSON.stringify(events);
    expect(json).toContain('staticmap'); // anti-vacuity: the snapshot reached us
    expect(json).toContain('%3Credacted%3E');
    expect(json).not.toMatch(/SECRETKEY|SECRETCODE/);
  });
});

describe('adaptive checkout against REAL rrweb (#485)', () => {
  it('takes a nested checkout snapshot from the emit path, masked like the first one', async () => {
    document.body.innerHTML = '<p id="t">SECRETTEXT</p>';
    const { createReplayCaptureProvider } = await import('./recorder');
    const added: Array<{ data: { type: number } }> = [];
    const provider = createReplayCaptureProvider({
      record: Object.assign((o: unknown) => record(o as never), {
        takeFullSnapshot: (record as unknown as { takeFullSnapshot(c?: boolean): void })
          .takeFullSnapshot,
      }),
      masking: resolveReplayMaskingOptions({}),
      checkoutEveryNms: 5,
      adaptiveCheckout: { maxEveryNms: 5, costFactor: 0 },
    });
    provider.init({
      captureAggregator: { addEntry: (e: { data: { type: number } }) => added.push(e) },
    } as never);
    provider.start({} as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    document.body.setAttribute('data-x', '1'); // an event after the interval: the provider checks out
    await new Promise((resolve) => setTimeout(resolve, 50));
    provider.stop();
    expect(added.filter((e) => e.data.type === 2).length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(added)).not.toContain('SECRETTEXT');
  });
});

describe('the real recorder (#929)', () => {
  it('has the mirror a changed <style> text is told apart by', () => {
    expect(typeof (record as unknown as { mirror?: { getNode?: unknown } }).mirror?.getNode).toBe(
      'function',
    );
  });
});

// The SDK's own provider over the real recorder: an HTML comment is recorded with no text (#941).
describe('HTML comments (#941)', () => {
  interface Node {
    id: number;
    type: number;
    tagName?: string;
    childNodes?: Node[];
  }
  const flat = (node: Node): Node[] => [node, ...(node.childNodes ?? []).flatMap(flat)];

  async function recordWith(html: string, act: () => void) {
    document.body.innerHTML = html;
    const events: Array<{ type: number; data: never }> = [];
    const provider = createReplayCaptureProvider({
      record: record as never,
      masking: resolveReplayMaskingOptions({ maskAllText: false }),
    });
    provider.init({
      captureAggregator: {
        addEntry: (entry: { data: { type: number; data: never } }) => events.push(entry.data),
      },
    } as unknown as CaptureProviderInit);
    provider.start({} as never);
    act();
    await new Promise((resolve) => setTimeout(resolve, 30));
    provider.stop();
    const snapshot = events.find((event) => event.type === SNAPSHOT_EVENT) as unknown as {
      data: { node: Node };
    };
    return { events, nodes: flat(snapshot.data.node), json: JSON.stringify(events) };
  }

  it('records each comment with no text, whether there at the start, added later or changed', async () => {
    const { json, nodes } = await recordWith(
      '<div id="d"><!--SECRET-start--><p>a</p><style></style></div>',
      () => {
        const div = document.getElementById('d') as HTMLElement;
        const comment = document.createComment('SECRET-added');
        div.append(comment);
        comment.data = 'SECRET-changed';
        (div.firstChild as Comment).data = 'SECRET-start-changed';
        (div.querySelector('style') as HTMLElement).append(document.createComment('SECRET-style'));
      },
    );
    expect(json.match(/.{120}SECRET-[a-z-]+.{40}/g)).toBeNull();
    expect(nodes.filter((node) => node.type === 5)).toEqual([
      expect.objectContaining({ textContent: '' }),
    ]);
  });

  // Leaving comments out (rrweb's `slimDOMOptions`) lost the first of these from the recording.
  it('records every element inserted around comments in one task', async () => {
    const { events } = await recordWith('<div id="d"><!--v1--><!--v2--><b>x</b></div>', () => {
      const div = document.getElementById('d') as HTMLElement;
      const [first, second] = [...div.childNodes] as [ChildNode, ChildNode];
      div.insertBefore(document.createElement('i'), first);
      div.insertBefore(document.createElement('u'), second);
    });
    const added = events.flatMap(
      (event) => (event.data as { adds?: Array<{ node: Node }> }).adds ?? [],
    );
    expect(added.map((add) => add.node.tagName).sort()).toEqual(['i', 'u']);
  });

  it('places a node added before a comment against that comment, which is still recorded', async () => {
    const { events, nodes } = await recordWith(
      '<div id="d"><i></i><!--anchor--><b></b></div>',
      () => {
        const div = document.getElementById('d') as HTMLElement;
        div.insertBefore(document.createElement('u'), div.childNodes[1] as Comment);
      },
    );
    const anchor = nodes.find((node) => node.type === 5) as Node;
    const added = events
      .flatMap(
        (event) =>
          (event.data as { adds?: Array<{ nextId: number | null; node: Node }> }).adds ?? [],
      )
      .find((add) => add.node.tagName === 'u');
    expect(added?.nextId).toBe(anchor.id);
  });
});
