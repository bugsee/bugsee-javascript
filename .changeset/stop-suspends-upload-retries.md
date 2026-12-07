---
'@bugsee/core': patch
'@bugsee/node': patch
---

A `stop(timeout)` that gives up waiting now also stops the upload retries. Before, the upload pipeline's retry back-off timers (about 10 s, 20 s and 40 s) outlived `stop()`: with an unreachable endpoint, `await client.stop(2000)` answered `false` after 2 s and the node process then stayed alive for about 67 s (bun: 75 s). Now the pipeline is suspended once `stop()` has answered `false`: pending back-off timers are cleared, bundles waiting for a slot are settled, and nothing is retried until the next `launch()`. Undelivered bundles stay staged in the durable queue for the next launch. `stop()` still answers `false` in that case, meaning the uploads could not be delivered in time. `flush(timeout)` also clears its own deadline timer when the uploads finish first, so the process no longer waits out the full deadline. The bounded stop that `relaunch()` issues is the exception: the process keeps running, so the old client keeps retrying as before.

Node recovery of a dead or stopped instance's staged bundles is fixed as well:
- The old copy is removed once this launch's durable queue keeps its own copy. Before, every later launch copied every copy again, so while offline the number of staged files doubled with each launch.
- A moved bundle keeps the time it was first staged.
- Bundles older than the 7-day retention are dropped during recovery, together with their report marker, so the incident is not rebuilt.
- A pending report marker for a bundle that moved is retired, the same way it is retired when the bundle is delivered.
