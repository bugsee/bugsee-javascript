---
'@bugsee/node': patch
---

A fatal error in a `worker_threads` worker now ends the worker as it does without the SDK: the parent gets the `error` event with the value, and a parent that does not listen for it fails too. Before, the SDK ended the thread with `process.exit`, so the parent saw only an exit and could end with code 0. The value is thrown again after the report is flushed; an `uncaughtExceptionMonitor` listener in the worker therefore sees it twice.
