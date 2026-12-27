# termenbox-ci

The build and release workflows of [Termenbox](https://termenbox.dev), a web terminal that keeps your sessions
alive across devices.

This repository holds automation only: GitHub Actions workflows, the small actions they share, and the webhook
Worker that starts them. The Termenbox code itself is not here. Most workflow files are generated from the
Termenbox source and are not edited in this repository.

## Where to get Termenbox

- Downloads, the installer and the documentation are on [termenbox.dev](https://termenbox.dev).
- Signed releases are published at [github.com/termenbox/termenbox](https://github.com/termenbox/termenbox) and on the
  download domain. Each release carries a signed manifest that the installer verifies.

## Shared actions

The workflows call the actions under `.github/actions/` (and, through `release-tools`, the scripts under `release/`)
by a full commit of this repository, and every such reference names the same commit. After a change to
`.github/actions/` or `release/` merges, the next commit runs the bump with the merge commit:

```sh
node scripts/bump-self-refs.mjs <commit of main>
```

`repo-checks` runs `scripts/check-self-refs.mjs`, which fails when two references name different commits or when the
commit is not on `main`.

## Logs and keys of the jobs that run pull request code

A job that runs a pull request's code holds no key after its checkout step: the checkout token is read-only and minted before the
code, and the job's log is sealed by `.github/actions/seal` with the public key `.github/keys/log-seal.pub.pem` (until that file holds a
key, the log is not kept). Statuses and the failure report belong to jobs that run none of that code (`report`, `ci`), which read
`needs.<job>.result`; the `ci` job opens the sealed logs with the private half (secret `LOG_OPEN_KEY`). `scripts/check-no-key-after-pr-code.mjs`
fails a workflow that breaks this, and `repo-checks` runs it.

## Questions and problems

Ask in the [product repository](https://github.com/termenbox/termenbox). Issues and discussions are switched off here.

To report a security problem, write to **security@termenbox.dev**. Please do not open a public issue for it.

## Attribution

Copyright (c) 2026 Sergei Strebulaev, doing business as Termenbox. This repository and Termenbox itself are
licensed under the end user licence agreement in [LICENSE](LICENSE).

The workflows call third-party actions, which keep their own licences (see [NOTICES](NOTICES)).
