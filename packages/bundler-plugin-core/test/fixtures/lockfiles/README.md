# Lockfile fixtures

Real lockfiles written by the real package managers (npm 6/7/11, pnpm 7/8/9/10, Yarn 1/3/4, Bun text and binary),
read by `src/deps/fixtures.test.ts` and `src/deps/credential-corpus.test.ts`. `generate.sh` regenerates them
(network required); the output is committed, never produced during the test run.

## The credential fixtures (`cred-*`, `cred-git-*`, `plain-git-*`, `cred-tarballs-*`)

They carry a FAKE token (`FAKE-TOKEN-0123456789`, `SECRETX`, `FAKE-B-123`, ...) in tarball and git URLs and, for
`cred-*`, a package from a token-authenticated private registry. `generate.sh` produces them against throwaway
local servers (`cred-server.mjs`, a git daemon, a static server) listening on `127.0.0.1`.

Rewrite: the lockfiles and manifests are static text the parser never fetches, and an `http://` dependency in a
committed `package.json` is a CodeQL "unencrypted download" alert. So after generating, every occurrence of the
local server is rewritten to a host that can never resolve, keeping the fake token and the paths:

| generated                                     | committed                          |
| --------------------------------------------- | ---------------------------------- |
| `http://deploy:<token>@127.0.0.1:47123/x.tgz` | `https://deploy:<token>@registry.invalid/x.tgz` |
| `git+http://oauth2:SECRETX@127.0.0.1:47125/…` | `git+https://oauth2:SECRETX@registry.invalid/…` |
| pnpm 5/6 key `127.0.0.1+47124/…`              | `registry.invalid/…`               |

(`rewrite_fixture_hosts` at the end of `generate.sh`.) An `http://` credential case that is not a fixture belongs
in a unit-test string literal (`spec.test.ts`), not in a `package.json`.

`cred-git-*` / `plain-git-*` / `cred-tarballs-*` have no generator section of their own: each is one `app`
package whose only dependencies are a credentialed git remote, a plain `git://` remote, or tarball URLs in four
credential spellings (`user:pw@`, a token as the user name, a `?token=` query, none), installed with the
manager named in the directory. Yarn 4 cannot clone from the credentialed remote, so it has no `cred-git` case.
