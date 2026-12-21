import { describe, expect, it } from 'vitest';
import { resourceTimingFields } from './resource-fields';

describe('resourceTimingFields', () => {
  it('emits nothing for an empty entry (every field absent)', () => {
    expect(resourceTimingFields({ startTime: 0 })).toEqual({});
  });

  describe('nextHopProtocol -> network.protocol.name/version', () => {
    const attrs = (v: unknown) => resourceTimingFields({ startTime: 0, nextHopProtocol: v });
    it.each([
      ['h3', '3'],
      ['h3-29', '3'],
      ['h2', '2'],
      ['h2c', '2'],
      ['H2', '2'],
    ])('%s -> http/%s', (raw, version) => {
      expect(attrs(raw)).toEqual({
        'network.protocol.name': 'http',
        'network.protocol.version': version,
      });
    });
    it.each([
      ['http/1.1', 'http', '1.1'],
      ['http/1.0', 'http', '1.0'],
      ['spdy/3', 'spdy', '3'],
    ])('%s -> %s/%s', (raw, name, version) => {
      expect(attrs(raw)).toEqual({
        'network.protocol.name': name,
        'network.protocol.version': version,
      });
    });
    it.each([
      [''],
      ['  '],
      ['unknown'],
      ['h'],
      ['http/'],
      [`${'x'.repeat(40)}/1`],
      [3],
      [null],
      [{}],
      [undefined],
    ])('omits %j', (raw) => {
      expect(attrs(raw)).toEqual({});
    });
  });

  describe('deliveryType -> resource.delivery_type', () => {
    const attrs = (v: unknown) => resourceTimingFields({ startTime: 0, deliveryType: v });
    it('keeps cache / navigational-prefetch', () => {
      expect(attrs('cache')).toEqual({ 'resource.delivery_type': 'cache' });
      expect(attrs('navigational-prefetch')).toEqual({
        'resource.delivery_type': 'navigational-prefetch',
      });
    });
    it.each([
      [''],
      ['  '],
      ['<script>'],
      [1],
      [null],
      [undefined],
      ['a'.repeat(65)],
    ])('omits %j', (raw) => {
      expect(attrs(raw)).toEqual({});
    });
  });

  describe('renderBlockingStatus -> resource.render_blocking_status', () => {
    const attrs = (v: unknown) => resourceTimingFields({ startTime: 0, renderBlockingStatus: v });
    it('keeps blocking / non-blocking', () => {
      expect(attrs('blocking')).toEqual({ 'resource.render_blocking_status': 'blocking' });
      expect(attrs('non-blocking')).toEqual({ 'resource.render_blocking_status': 'non-blocking' });
    });
    it.each([[''], ['maybe'], [true], [0], [undefined]])('omits %j', (raw) => {
      expect(attrs(raw)).toEqual({});
    });
  });

  describe('firstInterimResponseStart / finalResponseHeadersStart -> ms after the entry startTime', () => {
    it('reports whole ms relative to startTime', () => {
      expect(
        resourceTimingFields({
          startTime: 100,
          firstInterimResponseStart: 130.4,
          finalResponseHeadersStart: 180.6,
        }),
      ).toEqual({
        'resource.first_interim_response_ms': 30,
        'resource.final_response_headers_ms': 81,
      });
    });
    it('keeps a milestone equal to the start (0 ms)', () => {
      expect(resourceTimingFields({ startTime: 100, finalResponseHeadersStart: 100 })).toEqual({
        'resource.final_response_headers_ms': 0,
      });
    });
    it.each([
      [0],
      [-5],
      [Number.NaN],
      [Number.POSITIVE_INFINITY],
      ['130'],
      [null],
      [undefined],
      [50],
    ])('omits %j (unsupported / invalid / before the start)', (raw) => {
      expect(
        resourceTimingFields({
          startTime: 100,
          firstInterimResponseStart: raw,
          finalResponseHeadersStart: raw,
        }),
      ).toEqual({});
    });
    it('treats a 0 milestone as absent (no interim response / hidden cross-origin) even when the request itself started at 0', () => {
      expect(resourceTimingFields({ startTime: 0, firstInterimResponseStart: 0 })).toEqual({});
    });
    it('omits both when the start itself is unusable', () => {
      for (const startTime of [Number.NaN, Number.POSITIVE_INFINITY, '1' as unknown as number]) {
        expect(
          resourceTimingFields({
            startTime,
            firstInterimResponseStart: 130,
            finalResponseHeadersStart: 140,
          }),
        ).toEqual({});
      }
    });
  });

  describe('contentEncoding -> resource.content_encoding', () => {
    const attrs = (v: unknown) => resourceTimingFields({ startTime: 0, contentEncoding: v });
    it('keeps and lowercases a coding list', () => {
      expect(attrs('br')).toEqual({ 'resource.content_encoding': 'br' });
      expect(attrs('GZIP')).toEqual({ 'resource.content_encoding': 'gzip' });
      expect(attrs('gzip, br')).toEqual({ 'resource.content_encoding': 'gzip, br' });
    });
    it.each([
      [''],
      ['   '],
      ['a;b'],
      [7],
      [null],
      [undefined],
    ])('omits %j (none / invalid)', (raw) => {
      expect(attrs(raw)).toEqual({});
    });
  });

  it('length limits: 64-char token and 16-char protocol name are accepted, one more is not', () => {
    const ok = 'a'.repeat(64);
    expect(resourceTimingFields({ startTime: 0, contentEncoding: ok })).toEqual({
      'resource.content_encoding': ok,
    });
    expect(resourceTimingFields({ startTime: 0, contentEncoding: `${ok}a` })).toEqual({});
    const name = 'a'.repeat(16);
    expect(resourceTimingFields({ startTime: 0, nextHopProtocol: `${name}/3` })).toEqual({
      'network.protocol.name': name,
      'network.protocol.version': '3',
    });
    expect(resourceTimingFields({ startTime: 0, nextHopProtocol: `${name}a/3` })).toEqual({});
  });

  it('trims padded values', () => {
    expect(
      resourceTimingFields({ startTime: 0, contentEncoding: ' BR ', nextHopProtocol: ' h2 ' }),
    ).toEqual({
      'resource.content_encoding': 'br',
      'network.protocol.name': 'http',
      'network.protocol.version': '2',
    });
  });

  it('combines every field', () => {
    expect(
      resourceTimingFields({
        startTime: 10,
        nextHopProtocol: 'h2',
        deliveryType: 'cache',
        renderBlockingStatus: 'blocking',
        firstInterimResponseStart: 20,
        finalResponseHeadersStart: 25,
        contentEncoding: 'br',
      }),
    ).toEqual({
      'network.protocol.name': 'http',
      'network.protocol.version': '2',
      'resource.delivery_type': 'cache',
      'resource.render_blocking_status': 'blocking',
      'resource.first_interim_response_ms': 10,
      'resource.final_response_headers_ms': 15,
      'resource.content_encoding': 'br',
    });
  });
});
