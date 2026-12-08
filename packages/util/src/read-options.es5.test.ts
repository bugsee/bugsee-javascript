import { describe, expect, it } from 'vitest';
import { readCallerOptions } from './read-options';

// Round 24 (item 5): WHICH ES5-style options objects `readCallerOptions` binds, pinned BOTH ways so that a change is deliberate. Since
// round 23 a function on a prototype is bound only when that prototype is a constructor's (its own data `constructor` is a function
// whose own `prototype` is that very object) and the function is not itself a class (by its source text). Bound: a prototype extended
// in place, TypeScript's and Babel's ES5 class output, `util.inherits`, and a replaced prototype that resets `constructor`. NOT bound
// (handed on as it is, so a detached call runs without the instance as `this`): a child made with `Object.create(Base.prototype)` that
// never resets `constructor` (its own methods; the base's are still bound), a prototype replaced by an object literal without
// `constructor`, and a prototype that is a Proxy. A Proxy-wrapped class or a native constructor (`Map`) kept as an option on a
// prototype IS bound and loses its `prototype`: the class test reads source text, which a Proxy or native code does not show.

type Options = { onError?: () => unknown; onCrash?: () => unknown; endpoint?: string };

/** What a DETACHED call of each method answers (a bound one still sees its instance), and whether the read handed on a new function. */
function probe(instance: object): Record<string, unknown> {
  const read = readCallerOptions<Options>('m', instance);
  const result: Record<string, unknown> = {};
  for (const key of ['onError', 'onCrash'] as const) {
    const method = read[key];
    if (method === undefined) continue;
    let answer: unknown;
    try {
      answer = method.call(undefined);
    } catch (error) {
      answer = `threw ${(error as Error).name}`;
    }
    result[key] = { bound: method !== (instance as Options)[key], answer };
  }
  if (read.endpoint !== undefined) result.endpoint = read.endpoint;
  return result;
}

/** Evaluate a CommonJS module's source and return its exports. */
function load(source: string): Record<string, new () => object> {
  const module = { exports: {} as Record<string, new () => object> };
  new Function('module', 'exports', source)(module, module.exports);
  return module.exports;
}

// The class every compiler output below was made from (`ts.transpileModule`, target ES5, TypeScript 5.9.3; `@babel/preset-env` with
// `targets: { ie: '11' }`, Babel 7.26.10 as Next 16 bundles it, spec and loose):
//   class Base { constructor() { this.tag = 'base'; } onError() { return this.tag; } }
//   class Options extends Base {
//     constructor() { super(); this.tag = 'sub'; } onCrash() { return this.tag; } get endpoint() { return 'e:' + this.tag; } }
const TYPESCRIPT_ES5 = `var __extends = (this && this.__extends) || (function () {
    var extendStatics = function (d, b) {
        extendStatics = Object.setPrototypeOf ||
            ({ __proto__: [] } instanceof Array && function (d, b) { d.__proto__ = b; }) ||
            function (d, b) { for (var p in b) if (Object.prototype.hasOwnProperty.call(b, p)) d[p] = b[p]; };
        return extendStatics(d, b);
    };
    return function (d, b) {
        if (typeof b !== "function" && b !== null)
            throw new TypeError("Class extends value " + String(b) + " is not a constructor or null");
        extendStatics(d, b);
        function __() { this.constructor = d; }
        d.prototype = b === null ? Object.create(b) : (__.prototype = b.prototype, new __());
    };
})();
var Base = /** @class */ (function () {
    function Base() {
        this.tag = 'base';
    }
    Base.prototype.onError = function () { return this.tag; };
    return Base;
}());
var Options = /** @class */ (function (_super) {
    __extends(Options, _super);
    function Options() {
        var _this = _super.call(this) || this;
        _this.tag = 'sub';
        return _this;
    }
    Options.prototype.onCrash = function () { return this.tag; };
    Object.defineProperty(Options.prototype, "endpoint", {
        get: function () { return 'e:' + this.tag; },
        enumerable: false,
        configurable: true
    });
    return Options;
}(Base));
module.exports = { Base: Base, Options: Options };`;

const BABEL_ES5 = `function _callSuper(t, o, e) { return o = _getPrototypeOf(o), _possibleConstructorReturn(t, _isNativeReflectConstruct() ? Reflect.construct(o, e || [], _getPrototypeOf(t).constructor) : o.apply(t, e)); }
function _possibleConstructorReturn(t, e) { if (e && ("object" == _typeof(e) || "function" == typeof e)) return e; if (void 0 !== e) throw new TypeError("Derived constructors may only return object or undefined"); return _assertThisInitialized(t); }
function _assertThisInitialized(e) { if (void 0 === e) throw new ReferenceError("this hasn't been initialised - super() hasn't been called"); return e; }
function _isNativeReflectConstruct() { try { var t = !Boolean.prototype.valueOf.call(Reflect.construct(Boolean, [], function () {})); } catch (t) {} return (_isNativeReflectConstruct = function _isNativeReflectConstruct() { return !!t; })(); }
function _getPrototypeOf(t) { return _getPrototypeOf = Object.setPrototypeOf ? Object.getPrototypeOf.bind() : function (t) { return t.__proto__ || Object.getPrototypeOf(t); }, _getPrototypeOf(t); }
function _inherits(t, e) { if ("function" != typeof e && null !== e) throw new TypeError("Super expression must either be null or a function"); t.prototype = Object.create(e && e.prototype, { constructor: { value: t, writable: !0, configurable: !0 } }), Object.defineProperty(t, "prototype", { writable: !1 }), e && _setPrototypeOf(t, e); }
function _setPrototypeOf(t, e) { return _setPrototypeOf = Object.setPrototypeOf ? Object.setPrototypeOf.bind() : function (t, e) { return t.__proto__ = e, t; }, _setPrototypeOf(t, e); }
function _typeof(o) { "@babel/helpers - typeof"; return _typeof = "function" == typeof Symbol && "symbol" == typeof Symbol.iterator ? function (o) { return typeof o; } : function (o) { return o && "function" == typeof Symbol && o.constructor === Symbol && o !== Symbol.prototype ? "symbol" : typeof o; }, _typeof(o); }
function _classCallCheck(a, n) { if (!(a instanceof n)) throw new TypeError("Cannot call a class as a function"); }
function _defineProperties(e, r) { for (var t = 0; t < r.length; t++) { var o = r[t]; o.enumerable = o.enumerable || !1, o.configurable = !0, "value" in o && (o.writable = !0), Object.defineProperty(e, _toPropertyKey(o.key), o); } }
function _createClass(e, r, t) { return r && _defineProperties(e.prototype, r), t && _defineProperties(e, t), Object.defineProperty(e, "prototype", { writable: !1 }), e; }
function _toPropertyKey(t) { var i = _toPrimitive(t, "string"); return "symbol" == _typeof(i) ? i : i + ""; }
function _toPrimitive(t, r) { if ("object" != _typeof(t) || !t) return t; var e = t[Symbol.toPrimitive]; if (void 0 !== e) { var i = e.call(t, r || "default"); if ("object" != _typeof(i)) return i; throw new TypeError("@@toPrimitive must return a primitive value."); } return ("string" === r ? String : Number)(t); }
var Base = /*#__PURE__*/function () {
  function Base() {
    _classCallCheck(this, Base);
    this.tag = 'base';
  }
  return _createClass(Base, [{
    key: "onError",
    value: function onError() {
      return this.tag;
    }
  }]);
}();
var Options = /*#__PURE__*/function (_Base) {
  function Options() {
    var _this;
    _classCallCheck(this, Options);
    _this = _callSuper(this, Options);
    _this.tag = 'sub';
    return _this;
  }
  _inherits(Options, _Base);
  return _createClass(Options, [{
    key: "onCrash",
    value: function onCrash() {
      return this.tag;
    }
  }, {
    key: "endpoint",
    get: function get() {
      return 'e:' + this.tag;
    }
  }]);
}(Base);
module.exports = {
  Base: Base,
  Options: Options
};`;

const BABEL_ES5_LOOSE = `function _defineProperties(e, r) { for (var t = 0; t < r.length; t++) { var o = r[t]; o.enumerable = o.enumerable || !1, o.configurable = !0, "value" in o && (o.writable = !0), Object.defineProperty(e, _toPropertyKey(o.key), o); } }
function _createClass(e, r, t) { return r && _defineProperties(e.prototype, r), t && _defineProperties(e, t), Object.defineProperty(e, "prototype", { writable: !1 }), e; }
function _toPropertyKey(t) { var i = _toPrimitive(t, "string"); return "symbol" == typeof i ? i : i + ""; }
function _toPrimitive(t, r) { if ("object" != typeof t || !t) return t; var e = t[Symbol.toPrimitive]; if (void 0 !== e) { var i = e.call(t, r || "default"); if ("object" != typeof i) return i; throw new TypeError("@@toPrimitive must return a primitive value."); } return ("string" === r ? String : Number)(t); }
function _inheritsLoose(t, o) { t.prototype = Object.create(o.prototype), t.prototype.constructor = t, _setPrototypeOf(t, o); }
function _setPrototypeOf(t, e) { return _setPrototypeOf = Object.setPrototypeOf ? Object.setPrototypeOf.bind() : function (t, e) { return t.__proto__ = e, t; }, _setPrototypeOf(t, e); }
var Base = /*#__PURE__*/function () {
  function Base() {
    this.tag = 'base';
  }
  var _proto = Base.prototype;
  _proto.onError = function onError() {
    return this.tag;
  };
  return Base;
}();
var Options = /*#__PURE__*/function (_Base) {
  function Options() {
    var _this;
    _this = _Base.call(this) || this;
    _this.tag = 'sub';
    return _this;
  }
  _inheritsLoose(Options, _Base);
  var _proto2 = Options.prototype;
  _proto2.onCrash = function onCrash() {
    return this.tag;
  };
  return _createClass(Options, [{
    key: "endpoint",
    get: function get() {
      return 'e:' + this.tag;
    }
  }]);
}(Base);
module.exports = {
  Base: Base,
  Options: Options
};`;

const SUB = {
  onError: { bound: true, answer: 'sub' },
  onCrash: { bound: true, answer: 'sub' },
  endpoint: 'e:sub',
};

describe('readCallerOptions — which ES5 shapes are bound (round 24, pinned both ways)', () => {
  it.each([
    ['TypeScript 5.9 (target ES5, __extends)', TYPESCRIPT_ES5],
    ['Babel 7 preset-env (spec: _inherits + _createClass)', BABEL_ES5],
    ['Babel 7 preset-env (loose: _inheritsLoose)', BABEL_ES5_LOOSE],
  ])('BOUND: %s output, own AND inherited methods; the getter is read with the instance', (_n, source) => {
    const { Options: Compiled } = load(source);
    expect(probe(new (Compiled as new () => object)())).toEqual(SUB);
  });

  it('BOUND: an ES5 constructor whose prototype is extended in place', () => {
    function A(this: { tag: string }): void {
      this.tag = 'a';
    }
    A.prototype.onError = function (this: { tag: string } | undefined) {
      return this?.tag;
    };
    expect(probe(new (A as unknown as new () => object)())).toEqual({
      onError: { bound: true, answer: 'a' },
    });
  });

  it('BOUND: util.inherits (the child prototype is re-parented in place), own and inherited methods', async () => {
    // A runtime-portable package (no node types): node:util is reached untyped, in this node-only test.
    const { inherits } = (await import(/* @vite-ignore */ `node:${'util'}`)) as {
      inherits(child: unknown, base: unknown): void;
    };
    function Base(this: { tag: string }): void {
      this.tag = 'base';
    }
    Base.prototype.onError = function (this: { tag: string } | undefined) {
      return this?.tag;
    };
    function Child(this: { tag: string }): void {
      Base.call(this);
      this.tag = 'child';
    }
    inherits(Child, Base);
    Child.prototype.onCrash = function (this: { tag: string } | undefined) {
      return this?.tag;
    };
    expect(probe(new (Child as unknown as new () => object)())).toEqual({
      onError: { bound: true, answer: 'child' },
      onCrash: { bound: true, answer: 'child' },
    });
  });

  it('BOUND: a prototype replaced by a literal that sets `constructor`; an Object.create child that resets it', () => {
    function B(this: { tag: string }): void {
      this.tag = 'b';
    }
    B.prototype = {
      constructor: B,
      onError(this: { tag: string } | undefined) {
        return this?.tag;
      },
    };
    expect(probe(new (B as unknown as new () => object)())).toEqual({
      onError: { bound: true, answer: 'b' },
    });
    function Base(): void {}
    function Child(this: { tag: string }): void {
      this.tag = 'c';
    }
    Child.prototype = Object.create(Base.prototype);
    Child.prototype.constructor = Child;
    Child.prototype.onError = function (this: { tag: string } | undefined) {
      return this?.tag;
    };
    expect(probe(new (Child as unknown as new () => object)())).toEqual({
      onError: { bound: true, answer: 'c' },
    });
  });

  it('NOT bound: a prototype replaced by an object literal WITHOUT `constructor`', () => {
    function B(this: { tag: string }): void {
      this.tag = 'b';
    }
    const onError = function (this: { tag: string } | undefined) {
      return this?.tag;
    };
    B.prototype = { onError };
    expect(probe(new (B as unknown as new () => object)())).toEqual({
      onError: { bound: false, answer: undefined },
    });
  });

  it('NOT bound: the OWN methods of an Object.create(Base.prototype) child that never resets `constructor` (the base’s still are)', () => {
    function Base(this: { tag: string }): void {
      this.tag = 'base';
    }
    Base.prototype.onError = function (this: { tag: string } | undefined) {
      return this?.tag;
    };
    function Child(this: { tag: string }): void {
      Base.call(this);
      this.tag = 'child';
    }
    Child.prototype = Object.create(Base.prototype);
    Child.prototype.onCrash = function (this: { tag: string } | undefined) {
      return this?.tag;
    };
    expect(probe(new (Child as unknown as new () => object)())).toEqual({
      onError: { bound: true, answer: 'child' },
      onCrash: { bound: false, answer: undefined },
    });
  });

  it('NOT bound: a prototype whose `constructor` is INHERITED or an accessor, even one naming it (the getter never runs)', () => {
    function X(): void {}
    const onError = function (this: unknown) {
      return this;
    };
    // inherited: X.prototype has no own constructor, its prototype says X
    X.prototype = Object.assign(Object.create({ constructor: X }), { onError });
    expect(probe(new (X as unknown as new () => object)())).toEqual({
      onError: { bound: false, answer: undefined },
    });
    // an accessor `constructor` answering the function whose prototype this is
    function Y(): void {}
    let calls = 0;
    Y.prototype = Object.defineProperty({ onError }, 'constructor', {
      get() {
        calls++;
        return Y;
      },
    });
    expect(probe(new (Y as unknown as new () => object)())).toEqual({
      onError: { bound: false, answer: undefined },
    });
    expect(calls).toBe(0);
  });

  it('Proxies: a Proxy-wrapped options class, and a Proxy-wrapped instance, are BOUND; a Proxy as the PROTOTYPE is not', () => {
    class C {
      tag = 'c';
      onError(): string {
        return this.tag;
      }
    }
    const Wrapped = new Proxy(C, {});
    expect(probe(new Wrapped())).toEqual({ onError: { bound: true, answer: 'c' } });
    expect(probe(new Proxy(new C(), {}))).toEqual({ onError: { bound: true, answer: 'c' } });
    const behindProxy = new C();
    Object.setPrototypeOf(behindProxy, new Proxy(C.prototype, {}));
    expect(probe(behindProxy)).toEqual({ onError: { bound: false, answer: 'threw TypeError' } });
  });

  it('a class kept as an option on a prototype is handed on; Proxy-wrapped, or a native constructor, it IS bound (loses `prototype`)', () => {
    class Transport {}
    class Holder {}
    const wrapped = new Proxy(Transport, {});
    Object.defineProperty(Holder.prototype, 'Plain', { value: Transport });
    Object.defineProperty(Holder.prototype, 'Wrapped', { value: wrapped });
    Object.defineProperty(Holder.prototype, 'Store', { value: Map });
    const read = readCallerOptions<{ Plain: unknown; Wrapped: unknown; Store: unknown }>(
      'm',
      new Holder(),
    );
    expect(read.Plain).toBe(Transport);
    expect(read.Wrapped).not.toBe(wrapped);
    expect(Object.hasOwn(read.Wrapped as object, 'prototype')).toBe(false);
    expect(read.Store).not.toBe(Map);
    expect(Object.hasOwn(read.Store as object, 'prototype')).toBe(false);
  });
});
