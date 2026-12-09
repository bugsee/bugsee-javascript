import { Buffer } from 'node:buffer';
import type { NetworkEvent } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';
import {
  createNodeHttpInterceptor,
  type HttpModule,
  type NodeHttpTarget,
} from './http-interceptor';

// Round 20 (audit of caller-supplied bytes): the request-body observer read a chunk's OWN `buffer`/`byteOffset`/`byteLength` (a view)
// or `length` (a Buffer), and joined the chunks with `Buffer.concat`, inside the application's `req.write` / `req.end`. A Uint8Array
// subclass whose byteLength lies made it throw a RangeError out of `req.write`; an object with the Buffer prototype made `req.end`
// throw (the request never ended); a Buffer whose own `length` says 0 slipped past the body cap. The observer now locates the bytes
// through the intrinsic getters only, and never throws into the application's call: what it cannot read is `cant_read_data`.

class FakeReq {
  readonly writes: unknown[][] = [];
  readonly ends: unknown[][] = [];
  on(): this {
    return this;
  }
  prependListener(): this {
    return this;
  }
  write(...args: unknown[]): boolean {
    this.writes.push(args);
    return true;
  }
  end(...args: unknown[]): this {
    this.ends.push(args);
    return this;
  }
}

function harness(maxBodyBytes?: number) {
  let last: FakeReq | undefined;
  const mk = (): HttpModule['request'] => () => {
    last = new FakeReq();
    return last as unknown;
  };
  const target: NodeHttpTarget = {
    http: { request: mk(), get: mk() },
    https: { request: mk(), get: mk() },
  };
  const interceptor = createNodeHttpInterceptor({
    target,
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
  });
  const events: NetworkEvent[] = [];
  interceptor.onAny((_stage, payload) => events.push(payload as NetworkEvent));
  interceptor.start();
  target.http.request('http://api.test/x', { method: 'POST' });
  const body = () => events.find((e) => e.override === true)?.custom;
  return { req: last as FakeReq, body };
}

describe('the request-body observer and a chunk that lies about its bytes (round 20)', () => {
  it('a Uint8Array subclass whose byteLength lies: no throw out of write, its REAL bytes captured, the getter never read', () => {
    let reads = 0;
    class Lying extends Uint8Array {
      override get byteLength(): number {
        reads += 1;
        return 2 ** 40;
      }
      override get byteOffset(): number {
        reads += 1;
        return 3;
      }
    }
    const { req, body } = harness();
    const chunk = Lying.from([104, 105]);
    expect(() => req.write(chunk)).not.toThrow();
    req.end();
    expect(req.writes).toEqual([[chunk]]); // passed through to the original write
    expect(req.ends).toEqual([[]]);
    expect(body()?.body).toBe('hi');
    expect(reads).toBe(0);
  });

  it('an object with the Buffer prototype: write and end pass it through, end never throws, the body is cant_read_data', () => {
    let reads = 0;
    const spoof = Object.setPrototypeOf(
      {
        get length() {
          reads += 1;
          return 3;
        },
      },
      Buffer.prototype,
    );
    const { req, body } = harness();
    expect(() => req.write(spoof)).not.toThrow();
    expect(() => req.end()).not.toThrow();
    expect(req.writes.length === 1 && req.writes[0]?.[0] === spoof).toBe(true); // identity: a matcher would read the spoof
    expect(req.ends).toEqual([[]]);
    expect(body()).toMatchObject({ no_body_reason: 'cant_read_data' });
    expect(body()?.body).toBeUndefined();
    expect(reads).toBe(0);
  });

  it('a Buffer whose own length says 0 is counted by its real bytes: over the cap is size_too_large', () => {
    const chunk = Buffer.from('0123456789');
    Object.defineProperty(chunk, 'length', { value: 0 });
    const { req, body } = harness(5);
    req.write(chunk);
    req.end();
    expect(body()).toMatchObject({ no_body_reason: 'size_too_large' });
  });

  it('a chunk whose String() throws (end(chunk)): end still reaches the original, the body is cant_read_data', () => {
    const hostile = {
      toString() {
        throw new Error('no text');
      },
    };
    const { req, body } = harness();
    expect(() => req.end(hostile)).not.toThrow();
    expect(req.ends).toEqual([[hostile]]);
    expect(body()).toMatchObject({ no_body_reason: 'cant_read_data' });
  });

  it('the cap counts every chunk so far: chunks each under it, together over it, are size_too_large', () => {
    const { req, body } = harness(5);
    req.write(new Uint8Array([97, 98, 99]));
    req.end('def');
    expect(body()).toMatchObject({ no_body_reason: 'size_too_large' });
  });

  it('a chunk is copied when written: the application reusing its buffer before end() does not change the body', () => {
    const { req, body } = harness();
    const reused = new Uint8Array([104, 105]);
    req.write(reused);
    reused.set([120, 120]);
    req.end();
    expect(body()?.body).toBe('hi');
  });

  it('nothing is read after a chunk that cannot be: a later good chunk does not make a partial body', () => {
    const { req, body } = harness();
    req.write(Object.setPrototypeOf({}, Buffer.prototype));
    req.write('tail');
    req.end();
    expect(body()).toMatchObject({ no_body_reason: 'cant_read_data' });
  });
});
