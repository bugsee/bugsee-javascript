// REAL-BROWSER gate for the lifetime of the show-password latch (#803 item 3). The browser SDK's document watch (the same code the
// launched SDK runs) is bundled into a real Chromium page; each scenario toggles a password field the way real apps do and asks the
// SHARED latch (`isSensitiveInput`, what every consumer asks) about the field that is on screen. A revealed secret must stay masked
// for as long as it is one, and an unrelated field that took a login form's place must be released once the 2 s window is over.
//
// HEADLESS ONLY (no window, no focus stealing); the 2 s window is real time, so the waits are real.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const watchPath = fileURLToPath(
  new URL('../../browser/src/sensitive-latch-watch.ts', import.meta.url),
);
const corePath = fileURLToPath(new URL('../../core/src/index.ts', import.meta.url));

const entry = `
import { isSensitiveInput } from ${JSON.stringify(corePath)};
import { watchSensitiveTypeFlips } from ${JSON.stringify(watchPath)};
watchSensitiveTypeFlips();
window.__secret = (el) => isSensitiveInput(el);
`;

async function bundle(): Promise<string> {
  const result = await build({
    stdin: {
      contents: entry,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      loader: 'ts',
    },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome110',
    write: false,
  });
  const out = result.outputFiles[0];
  if (out === undefined) throw new Error('esbuild produced no output');
  return out.text;
}

const PAGE = '<!doctype html><html><body><div id="root"></div></body></html>';
const SECRET = 'hunter2';

let browser: Browser;
let script: string;
let page: Page;

beforeAll(async () => {
  script = await bundle();
  browser = await chromium.launch({ headless: true });
}, 120_000);
afterAll(async () => {
  await browser?.close();
});
beforeEach(async () => {
  page?.isClosed() === false && (await page.close());
  page = await browser.newPage();
  await page.setContent(PAGE);
  await page.addScriptTag({ content: script });
}, 30_000);

/** Let the mutation observers deliver. */
const settle = (): Promise<void> => page.evaluate(() => new Promise((r) => setTimeout(r, 60)));
const wait = (ms: number): Promise<void> => page.waitForTimeout(ms);
/** Is the input with this DOM id masked as a secret right now, by the question every consumer asks? */
const masked = (id: string): Promise<boolean> =>
  page.evaluate(
    (i) =>
      (window as unknown as { __secret(el: Element): boolean }).__secret(
        document.getElementById(i) as Element,
      ),
    id,
  );

/** A login form: a password field holding the secret, inside a wrapper, inside #root. */
const mountPassword = (): Promise<void> =>
  page.evaluate((secret) => {
    document.getElementById('root')!.innerHTML =
      `<form id="f"><label>Password <span id="slot"><input id="pw" name="pw" type="password" value="${secret}"></span></label></form>`;
  }, SECRET);

const TOGGLES: Record<string, string> = {
  'type flip on the same element': `document.getElementById('pw').type='text'`,
  'element swap (same parent, no keys)': `const o=document.getElementById('pw');const n=document.createElement('input');n.id='shown';n.type='text';n.value=o.value;o.replaceWith(n)`,
  'swap inside a wrapper': `const s=document.getElementById('slot');const w=document.createElement('span');w.innerHTML='<input id="shown" type="text">';w.firstChild.value=document.getElementById('pw').value;s.replaceChildren(w)`,
  'React-style re-render of the input': `const s=document.getElementById('slot');const v=document.getElementById('pw').value;s.innerHTML='';const n=document.createElement('input');n.id='shown';n.setAttribute('type','text');s.appendChild(n);n.value=v`,
  'swap with an id and name change': `const o=document.getElementById('pw');const n=document.createElement('input');n.id='shown';n.name='pw-visible';n.type='text';n.value=o.value;o.replaceWith(n)`,
  'cloneNode with a new type': `const o=document.getElementById('pw');const n=o.cloneNode(true);n.removeAttribute('id');n.id='shown';n.type='text';o.replaceWith(n)`,
};

/** The id of the input on screen after a toggle (`pw` when it was flipped in place). */
const shownId = (name: string): string => (name.startsWith('type flip') ? 'pw' : 'shown');

describe('a revealed secret stays masked for as long as it is one (#803 item 3)', () => {
  for (const [name, op] of Object.entries(TOGGLES)) {
    it(`${name}: masked at once, and still masked well after the 2 s window`, async () => {
      await mountPassword();
      expect(await masked('pw')).toBe(true); // the control: the live secret
      await page.evaluate(op);
      await settle();
      expect(await masked(shownId(name))).toBe(true);
      await wait(2600);
      expect(await masked(shownId(name))).toBe(true);
    }, 30_000);
  }

  it('a toggle repeated several times, forth and back by swapping elements, is masked every time', async () => {
    await mountPassword();
    for (let round = 0; round < 5; round += 1) {
      await page.evaluate((secret) => {
        const slot = document.getElementById('slot')!;
        const cur = slot.querySelector('input')!;
        const next = document.createElement('input');
        next.id = 'cur';
        next.type = cur.type === 'password' ? 'text' : 'password';
        next.value = cur.value || secret;
        cur.id = '';
        slot.replaceChildren(next);
      }, SECRET);
      await settle();
      expect(await masked('cur'), `round ${round}`).toBe(true);
    }
  }, 30_000);

  it('toggling again after the window of the first toggle is masked too', async () => {
    await mountPassword();
    await page.evaluate(TOGGLES['element swap (same parent, no keys)'] as string);
    await settle();
    expect(await masked('shown')).toBe(true);
    await wait(2600);
    // back to password, then show again by a new swap: a new window of its own
    await page.evaluate((secret) => {
      const slot = document.getElementById('slot')!;
      const back = document.createElement('input');
      back.id = 'pw';
      back.type = 'password';
      back.value = secret;
      slot.replaceChildren(back);
    }, SECRET);
    await settle();
    await page.evaluate(TOGGLES['element swap (same parent, no keys)'] as string);
    await settle();
    expect(await masked('shown')).toBe(true);
    await wait(2600);
    expect(await masked('shown')).toBe(true);
  }, 30_000);

  it('a swap whose value arrives LATER (a task or a microtask after the insertion, or a trimmed copy) is still the secret after the window', async () => {
    for (const how of ['task', 'microtask', 'trimmed', 'never']) {
      await mountPassword();
      await page.evaluate((h) => {
        const o = document.getElementById('pw') as HTMLInputElement;
        const n = document.createElement('input');
        n.id = `shown-${h}`; // (a new id each round: an earlier round's id is not a live loss key)
        n.type = 'text';
        o.replaceWith(n); // no value, no keys: a lone field for a lone field
        if (h === 'task') setTimeout(() => (n.value = 'hunter2'), 0);
        if (h === 'microtask') queueMicrotask(() => (n.value = 'hunter2'));
        if (h === 'trimmed') n.value = 'hunter2 ';
      }, how);
      await settle();
      expect(await masked(`shown-${how}`), how).toBe(true);
      await wait(2600);
      // the user (re)types the secret into the visible field after the window
      await page.evaluate(
        (h) => ((document.getElementById(`shown-${h}`) as HTMLInputElement).value = 'typed-secret'),
        how,
      );
      expect(await masked(`shown-${how}`), `${how}, after the window`).toBe(true);
    }
  }, 60_000);

  it('a key shared with the lost field that is set AFTER the swap is the same field, after the window too', async () => {
    await mountPassword();
    await page.evaluate(() => {
      const o = document.getElementById('pw') as HTMLInputElement;
      const n = document.createElement('input');
      n.id = 'shown';
      n.type = 'text';
      o.replaceWith(n);
      setTimeout(() => n.setAttribute('name', 'pw'), 0);
    });
    await settle();
    await wait(2600);
    expect(await masked('shown')).toBe(true);
  }, 30_000);

  it('a field wrapper with an eye button and icon, or a label row, swapped with no keys and no value yet, is still the field after the window', async () => {
    for (const shape of ['eye', 'label-row', 'split-batch']) {
      await mountPassword();
      await page.evaluate((sh) => {
        const slot = document.getElementById('slot')!;
        const old = document.getElementById('pw')!;
        const field = () => {
          const w = document.createElement('div');
          w.innerHTML =
            '<label>Password</label><span><input type="text"><button><svg><path/></svg></button></span>';
          (w.querySelector('input') as HTMLInputElement).id = `w-${sh}`;
          return w;
        };
        if (sh === 'split-batch') {
          old.remove();
          setTimeout(() => slot.appendChild(field()), 500);
        } else {
          slot.replaceChildren(field());
        }
      }, shape);
      await wait(700);
      expect(await masked(`w-${shape}`), shape).toBe(true);
      await wait(2300);
      await page.evaluate(
        (sh) => ((document.getElementById(`w-${sh}`) as HTMLInputElement).value = 'typed-secret'),
        shape,
      );
      expect(await masked(`w-${shape}`), `${shape}, after the window`).toBe(true);
    }
  }, 60_000);

  it('a field row with a "show" checkbox, a hidden input and an eye button, or a multi-path icon, is the field after the window (empty, then typed)', async () => {
    const SHAPES: Record<string, string> = {
      checkbox: '<span><input type="text"></span><label><input type="checkbox"> Show</label>',
      hidden:
        '<input type="hidden" name="csrf" value="x"><span><input type="text"><button><span></span><svg><g><path/><path/></g></svg></button></span>',
      icon: `<label><abbr>*</abbr>Password</label><svg>${'<path/>'.repeat(12)}</svg><fieldset><legend>Hint</legend><span><input type="text"><button><svg>${'<circle/>'.repeat(8)}</svg></button></span></fieldset><small>help</small>`,
    };
    for (const [name, html] of Object.entries(SHAPES)) {
      await mountPassword();
      await page.evaluate(
        ([n, h]) => {
          const slot = document.getElementById('slot')!;
          const row = document.createElement('div');
          row.innerHTML = h as string;
          (row.querySelector('input[type=text]') as HTMLInputElement).id = `row-${n}`;
          slot.replaceChildren(row);
        },
        [name, html],
      );
      await wait(3000);
      await page.evaluate(
        (n) => ((document.getElementById(`row-${n}`) as HTMLInputElement).value = 'typed-secret'),
        name,
      );
      expect(await masked(`row-${name}`), name).toBe(true);
    }
  }, 60_000);

  it('click "show" (an empty field), then type after 3 s: masked for each plain swap shape', async () => {
    const OPS: Record<string, string> = {
      'element swap': `const o=document.getElementById('pw');const n=document.createElement('input');n.id='typed';n.type='text';o.replaceWith(n)`,
      'swap in a wrapper': `const s=document.getElementById('slot');const w=document.createElement('span');w.innerHTML='<input id="typed" type="text">';s.replaceChildren(w)`,
      're-render': `const s=document.getElementById('slot');s.innerHTML='';const n=document.createElement('input');n.id='typed';n.setAttribute('type','text');s.appendChild(n)`,
      'clone with a new type': `const o=document.getElementById('pw');const n=o.cloneNode(false);n.removeAttribute('id');n.removeAttribute('value');n.id='typed';n.type='text';o.replaceWith(n)`,
    };
    for (const [name, op] of Object.entries(OPS)) {
      await page.evaluate(() => {
        document.getElementById('root')!.innerHTML =
          '<form><label>Password <span id="slot"><input id="pw" name="pw" type="password"></span></label></form>';
      });
      await page.evaluate(op);
      await wait(3000);
      await page.evaluate(
        () => ((document.getElementById('typed') as HTMLInputElement).value = 'typed-secret'),
      );
      expect(await masked('typed'), name).toBe(true);
    }
  }, 60_000);

  it('a form leaving a parent does not downgrade a lone toggle there a moment later', async () => {
    await page.evaluate(() => {
      document.getElementById('root')!.innerHTML =
        '<div id="host"><form id="f1"><input id="u" name="user" type="text"><input id="p1" type="password"></form><input id="pw" type="password"></div>';
    });
    await settle();
    await page.evaluate(() => document.getElementById('f1')!.remove()); // a form (secret + username) leaves #host
    await wait(300);
    await page.evaluate(() => {
      const o = document.getElementById('pw')!;
      const n = document.createElement('input');
      n.id = 'typed';
      n.type = 'text';
      o.replaceWith(n);
    });
    await wait(3000);
    await page.evaluate(
      () => ((document.getElementById('typed') as HTMLInputElement).value = 'typed-secret'),
    );
    expect(await masked('typed')).toBe(true);
  }, 30_000);

  it('two cached inputs attached in turn (the show / hide toggle of a design system) stay masked, window after window', async () => {
    await mountPassword();
    await page.evaluate(() => {
      const pw = document.getElementById('pw') as HTMLInputElement;
      const tx = document.createElement('input');
      tx.id = 'shown';
      tx.type = 'text';
      Object.assign(window, { pw, tx });
    });
    for (let round = 0; round < 3; round += 1) {
      await page.evaluate(() => {
        const w = window as unknown as { pw: HTMLInputElement; tx: HTMLInputElement };
        w.tx.value = w.pw.value;
        w.pw.replaceWith(w.tx);
      });
      await settle();
      expect(await masked('shown'), `show ${round}`).toBe(true);
      await wait(2300);
      expect(await masked('shown'), `shown for 2.3 s ${round}`).toBe(true);
      await page.evaluate(() => {
        const w = window as unknown as { pw: HTMLInputElement; tx: HTMLInputElement };
        w.tx.replaceWith(w.pw);
      });
      await settle();
    }
  }, 60_000);
});

describe('a login to app transition does not keep the app masked (#803 item 3)', () => {
  it("app inputs that took the login form's place are masked inside the window and released after it", async () => {
    await mountPassword();
    await page.evaluate(() => {
      const root = document.getElementById('root')!;
      root.innerHTML =
        '<main><input id="search" type="text" placeholder="Search"><input id="note" type="text" value="hello"></main>';
    });
    await settle();
    expect(await masked('search')).toBe(true); // within the window: held by position
    await wait(2600);
    expect(await masked('search')).toBe(false);
    expect(await masked('note')).toBe(false);
    // typing in them later stays unmasked
    await page.evaluate(() => {
      (document.getElementById('search') as HTMLInputElement).value = 'query';
    });
    await settle();
    expect(await masked('search')).toBe(false);
  }, 30_000);

  it('an app input added long after the login left was never a replacement', async () => {
    await mountPassword();
    await page.evaluate(() => {
      document.getElementById('root')!.innerHTML = '';
    });
    await settle();
    await wait(2600);
    await page.evaluate(() => {
      document.getElementById('root')!.innerHTML = '<input id="search" type="text">';
    });
    await settle();
    expect(await masked('search')).toBe(false);
  }, 30_000);
});

/** Set the page up, run the change, wait, type into `id`, and ask whether it is masked. */
const afterTyping = async (setup: string, op: string, id: string, ms = 3000): Promise<boolean> => {
  await page.evaluate(setup);
  await settle();
  await page.evaluate(op);
  await wait(ms);
  await page.evaluate(
    (i) => ((document.getElementById(i) as HTMLInputElement).value = 'typed'),
    id,
  );
  return masked(id);
};

// Round 3 review of the narrow review: a show-password toggle replaces a FIELD ROW; a login form or a page is a transition.
describe('a toggle replaces a field row, not a form or a page (#803 item 3)', () => {
  it('P1: an identifier-first login (hidden username, password, "remember me", a button) replaced by a small dashboard: released after 2 s', async () => {
    const masked3s = await afterTyping(
      `document.getElementById('root').innerHTML='<div id="outlet"><div class="login"><h1>Welcome back</h1><p>u@x.com <a>Change</a></p><form><input type="hidden" name="username" value="u@x.com"><label>Password <input type="password" id="lp"></label><label><input type="checkbox"> Remember me</label><button>Sign in</button><a>Forgot?</a></form></div></div>'`,
      `const o=document.getElementById('outlet');const d=document.createElement('div');d.innerHTML='<header><a>Logo</a><nav><a>Home</a><a>Projects</a><a>Reports</a></nav><input id="search" type="search" placeholder="Search"><img alt=""></header><main><section><h2>Dashboard</h2><div class="sk"></div><div class="sk"></div><div class="sk"></div></section></main>';o.replaceChildren(d)`,
      'search',
    );
    expect(masked3s).toBe(false);
  }, 30_000);

  it('P1b: the same login replaced by an empty shell filled 100 ms later: released after 2 s', async () => {
    await page.evaluate(
      `document.getElementById('root').innerHTML='<div id="outlet"><div class="login"><form><input type="hidden" name="username" value="u"><input type="password" id="lp"><label><input type="checkbox"> Remember</label><button>Go</button></form></div></div>'`,
    );
    await settle();
    await page.evaluate(
      `const o=document.getElementById('outlet');const d=document.createElement('div');d.id='shell';o.replaceChildren(d)`,
    );
    await wait(100);
    await page.evaluate(
      `const h=document.createElement('header');h.innerHTML='<a>Logo</a><input id="search2" type="search">';document.getElementById('shell').appendChild(h);const m=document.createElement('main');for(let i=0;i<200;i++){m.appendChild(document.createElement('div'))}document.getElementById('shell').appendChild(m)`,
    );
    await wait(3000);
    expect(await masked('search2')).toBe(false);
  }, 30_000);

  it('a classic email + password form replaced by a text field: released after 2 s', async () => {
    expect(
      await afterTyping(
        `document.getElementById('root').innerHTML='<div id="box"><form><input type="email" name="e"><input type="password" name="p"><button type="submit">Log in</button></form></div>'`,
        `const b=document.getElementById('box');const n=document.createElement('input');n.id='q';n.type='text';b.replaceChildren(n)`,
        'q',
      ),
    ).toBe(false);
  }, 30_000);

  it('a formless login step with an EXPLICIT submit button (no <form>) replaced by a text field: released after 2 s (the real selector in a real DOM)', async () => {
    for (const submit of [
      '<button type="submit">Next</button>',
      '<input type="submit" value="Next">',
    ]) {
      expect(
        await afterTyping(
          `document.getElementById('root').innerHTML='<div id="card"><div><input type="password" name="p">${submit}</div></div>'`,
          `const b=document.getElementById('card');const n=document.createElement('input');n.id='q';n.type='text';b.replaceChildren(n)`,
          'q',
        ),
        submit,
      ).toBe(false);
    }
  }, 60_000);

  it('P2: "show passwords" re-renders a password and its confirmation as a group: both stay masked', async () => {
    expect(
      await afterTyping(
        `document.getElementById('root').innerHTML='<form><div id="grp"><div class="g"><label>Password <input type="password"></label><label>Confirm <input type="password"></label></div></div><label><input type="checkbox"> Show passwords</label></form>'`,
        `const g=document.getElementById('grp');const n=document.createElement('div');n.innerHTML='<label>Password <input id="s1" type="text"></label><label>Confirm <input id="s2" type="text"></label>';g.replaceChildren(n)`,
        's1',
      ),
    ).toBe(true);
    expect(await masked('s2')).toBe(true);
  }, 30_000);

  it("P3: Chrome's hidden username input (display:none) inside the field wrapper is not a second control", async () => {
    expect(
      await afterTyping(
        `document.getElementById('root').innerHTML='<form><div id="slot"><div><input type="text" autocomplete="username" style="display:none" value="u"><input type="password"><button type="button">eye</button></div></div></form>'`,
        `const s=document.getElementById('slot');const n=document.createElement('div');n.innerHTML='<input type="text" autocomplete="username" style="display:none" value="u"><input id="s3" type="text"><button type="button">eye</button>';s.replaceChildren(n)`,
        's3',
      ),
    ).toBe(true);
  }, 30_000);

  it('P4: an add-first animated swap after an earlier form loss from the same parent stays masked', async () => {
    await page.evaluate(
      `document.getElementById('root').innerHTML='<div id="host"><div id="f1"><input type="text" name="u"><input type="password"></div><input id="pw" type="password"></div>'`,
    );
    await settle();
    await page.evaluate(`document.getElementById('f1').remove()`);
    await wait(200);
    await page.evaluate(
      `const h=document.getElementById('host');const n=document.createElement('input');n.id='s4';n.type='text';h.appendChild(n)`,
    );
    await wait(150);
    await page.evaluate(`document.getElementById('pw').remove()`);
    await wait(3000);
    await page.evaluate(`document.getElementById('s4').value='typed'`);
    expect(await masked('s4')).toBe(true);
  }, 30_000);

  it('P5 control: the same add-first animated swap without the earlier loss stays masked', async () => {
    await page.evaluate(
      `document.getElementById('root').innerHTML='<div id="host"><input id="pw" type="password"></div>'`,
    );
    await settle();
    await page.evaluate(
      `const h=document.getElementById('host');const n=document.createElement('input');n.id='s5';n.type='text';h.appendChild(n)`,
    );
    await wait(150);
    await page.evaluate(`document.getElementById('pw').remove()`);
    await wait(3000);
    expect(await masked('s5')).toBe(true);
  }, 30_000);

  it('#803 item 11: an empty wrapper added where the secret left, evicted by a burst of >64 empties, still anchors the real field filled into it', async () => {
    await page.evaluate(
      `document.getElementById('root').innerHTML='<div id="host"><input id="pw" type="password" value="${SECRET}"></div><div id="elsewhere"></div>'`,
    );
    await settle();
    await page.evaluate(
      `const h=document.getElementById('host');document.getElementById('pw').remove();const sk=document.createElement('div');sk.id='sk';h.appendChild(sk)`,
    );
    await settle();
    await page.evaluate(
      `const e=document.getElementById('elsewhere');for(let i=0;i<80;i++){e.appendChild(document.createElement('div'))}`,
    );
    await settle();
    await page.evaluate(
      `const n=document.createElement('input');n.id='filled';n.type='text';document.getElementById('sk').appendChild(n)`,
    );
    await settle();
    expect(await masked('filled')).toBe(true);
  }, 30_000);

  it('#803 item 11, add first (animated swap): a wrapper evicted before the secret leaves still anchors its fill', async () => {
    await page.evaluate(
      `document.getElementById('root').innerHTML='<div id="host"><input id="pw" type="password" value="${SECRET}"></div><div id="elsewhere"></div>'`,
    );
    await settle();
    await page.evaluate(
      `const sk=document.createElement('div');sk.id='sk';document.getElementById('host').appendChild(sk)`,
    );
    await settle();
    await page.evaluate(
      `const e=document.getElementById('elsewhere');for(let i=0;i<80;i++){e.appendChild(document.createElement('div'))}`,
    );
    await settle();
    await page.evaluate(`document.getElementById('pw').remove()`);
    await settle();
    await page.evaluate(
      `const n=document.createElement('input');n.id='filled';n.type='text';document.getElementById('sk').appendChild(n)`,
    );
    await settle();
    expect(await masked('filled')).toBe(true);
  }, 30_000);

  it('#803 item 11: the anchor is the wrapper, not the parent: a field added into a PRE-EXISTING sibling is released after the window', async () => {
    await page.evaluate(
      `document.getElementById('root').innerHTML='<div id="host"><input id="pw" type="password" value="${SECRET}"><div id="search"></div></div><div id="elsewhere"></div>'`,
    );
    await settle();
    await page.evaluate(
      `document.getElementById('pw').remove();const sk=document.createElement('div');document.getElementById('host').appendChild(sk)`,
    );
    await settle();
    await page.evaluate(
      `const e=document.getElementById('elsewhere');for(let i=0;i<80;i++){e.appendChild(document.createElement('div'))}`,
    );
    await settle();
    await page.evaluate(
      `const n=document.createElement('input');n.id='q';n.type='text';document.getElementById('search').appendChild(n)`,
    );
    await wait(2600);
    expect(await masked('q')).toBe(false);
  }, 30_000);

  // #803 item 4: a custom element swapped for another one; the field lives in an OPEN shadow root that no light query enters.
  const DEFINE = `
    class PwField extends HTMLElement {
      constructor(){ super(); this.attachShadow({mode:'open'}); }
      connectedCallback(){ if(!this.shadowRoot.firstChild){ this.shadowRoot.innerHTML='<input id="inner" type="'+(this.getAttribute('kind')||'password')+'">'; } }
    }
    customElements.define('pw-field', PwField);`;
  /** Is the input inside the open shadow root of `#host`'s child asked about as a secret by the shared question? */
  const innerMasked = (hostId: string): Promise<boolean> =>
    page.evaluate(
      (id) =>
        (window as unknown as { __secret(el: Element): boolean }).__secret(
          document.getElementById(id)!.shadowRoot!.getElementById('inner')!,
        ),
      hostId,
    );

  it('#803 item 4: a custom element with a password in its open shadow root, replaced by one whose inner input is type=text, is masked', async () => {
    await page.evaluate(DEFINE);
    await page.evaluate(
      `document.getElementById('root').innerHTML='<div id="slot"><pw-field id="a"></pw-field></div>'`,
    );
    await settle();
    expect(await innerMasked('a')).toBe(true); // the control: the live secret, in the shadow root
    await page.evaluate(
      `const n=document.createElement('pw-field');n.id='b';n.setAttribute('kind','text');document.getElementById('slot').replaceChildren(n)`,
    );
    await settle();
    expect(await innerMasked('b')).toBe(true);
    await wait(2600);
    expect(await innerMasked('b')).toBe(true); // a lone field for a lone field: for good
  }, 30_000);

  it('#803 item 4: a flip inside the open shadow root of a custom element (nothing asked about it yet) is caught by the observer on that root', async () => {
    await page.evaluate(DEFINE);
    await page.evaluate(
      `document.getElementById('root').innerHTML='<div id="slot"><pw-field id="a"></pw-field></div>'`,
    );
    await settle();
    await page.evaluate(
      `document.getElementById('a').shadowRoot.getElementById('inner').type='text'`,
    );
    await settle();
    expect(await innerMasked('a')).toBe(true);
  }, 30_000);

  it('#803 item 4: a custom element whose input is not a secret is not masked after a swap into an unrelated one', async () => {
    await page.evaluate(DEFINE);
    await page.evaluate(
      `document.getElementById('root').innerHTML='<div id="s1"><pw-field id="a" kind="text"></pw-field></div><div id="s2"></div>'`,
    );
    await settle();
    await page.evaluate(
      `const n=document.createElement('pw-field');n.id='b';n.setAttribute('kind','text');document.getElementById('s2').appendChild(n)`,
    );
    await settle();
    expect(await innerMasked('b')).toBe(false);
  }, 30_000);

  it('#803 item 4: the replacement element fills its open shadow root LATER (a microtask, a timer): still masked', async () => {
    await page.evaluate(`
      class LazyField extends HTMLElement {
        constructor(){ super(); this.attachShadow({mode:'open'}); }
        connectedCallback(){
          const kind=this.getAttribute('kind')||'password';
          setTimeout(()=>{ this.shadowRoot.innerHTML='<input id="inner" type="'+kind+'">'; }, 80);
        }
      }
      customElements.define('lazy-field', LazyField);`);
    await page.evaluate(
      `document.getElementById('root').innerHTML='<div id="slot"><lazy-field id="a"></lazy-field></div>'`,
    );
    await page.waitForFunction(
      () => document.getElementById('a')?.shadowRoot?.getElementById('inner') != null,
    );
    expect(await innerMasked('a')).toBe(true);
    await page.evaluate(
      `const n=document.createElement('lazy-field');n.id='b';n.setAttribute('kind','text');document.getElementById('slot').replaceChildren(n)`,
    );
    await page.waitForFunction(
      () => document.getElementById('b')?.shadowRoot?.getElementById('inner') != null,
    );
    expect(await innerMasked('b')).toBe(true);
  }, 30_000);
});
