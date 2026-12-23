// The source of the optional GZIP WORKER (#482) as a string: a worker starts from a `blob:` URL (or a self-hosted file), so its code
// cannot import the SDK's modules, and it runs in another realm where the `@bugsee/util` aliases do not exist (CLAUDE.md rule 3).
// `gzip-worker.test.ts` runs THIS text against a fake worker scope, and the e2e suites run it in real engines.
//
// It does one thing: for each report's replay stream (a JOB), UTF-8-encode the serialized text the main thread posts and gzip it with
// the platform's `CompressionStream`, then hand the gzip chunks back (transferred). Only already-masked serialized text ever reaches it.
//
// PROTOCOL (plain objects):
//   in   { op: 'init' }                      answer `ready`, or `unsupported` where `CompressionStream('gzip')` cannot be built
//   in   { op: 'begin', job }                start a gzip stream
//   in   { op: 'push', job, s }              the next batch of text (in order)
//   in   { op: 'end', job }                  no more text: answer `done` with the chunks, or `fail`
//   in   { op: 'abort', job }                drop the job
//   out  { op: 'ready' } | { op: 'unsupported' } | { op: 'done', job, parts } | { op: 'fail', job, error }
export const GZIP_WORKER_SOURCE = `'use strict';
var jobs = {};
function fail(id, error) {
  delete jobs[id];
  self.postMessage({ op: 'fail', job: id, error: String(error && error.message ? error.message : error) });
}
function begin(id) {
  var cs = new CompressionStream('gzip');
  var job = { writer: cs.writable.getWriter(), reader: cs.readable.getReader(), parts: [], error: undefined, chain: Promise.resolve(), enc: new TextEncoder() };
  job.pump = (function () {
    return job.reader.read().then(function next(r) {
      if (r.done) return;
      job.parts.push(r.value);
      return job.reader.read().then(next);
    });
  })().catch(function (e) { job.error = job.error || { e: e }; });
  jobs[id] = job;
}
function note(job, e) { if (!job.error) job.error = { e: e }; }
self.onmessage = function (event) {
  var m = event.data;
  var job = jobs[m.job];
  try {
    if (m.op === 'init') {
      try { new CompressionStream('gzip'); self.postMessage({ op: 'ready' }); } catch (e) { self.postMessage({ op: 'unsupported' }); }
    } else if (m.op === 'begin') {
      begin(m.job);
    } else if (m.op === 'push') {
      if (!job) return;
      job.chain = job.chain.then(function () { if (!job.error) return job.writer.write(job.enc.encode(m.s)); }).catch(function (e) { note(job, e); });
    } else if (m.op === 'end') {
      if (!job) return;
      job.chain.then(function () { return job.writer.close(); }).then(function () { return job.pump; }).then(function () {
        if (job.error) throw job.error.e;
        delete jobs[m.job];
        self.postMessage({ op: 'done', job: m.job, parts: job.parts }, job.parts.map(function (p) { return p.buffer; }));
      }).catch(function (e) { fail(m.job, e); });
    } else if (m.op === 'abort') {
      if (!job) return;
      delete jobs[m.job];
      job.writer.abort().catch(function () {});
      job.reader.cancel().catch(function () {});
    }
  } catch (e) {
    if (m.job !== undefined) fail(m.job, e);
  }
};
`;
