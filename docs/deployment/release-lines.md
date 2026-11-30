# Release lines

Which branch an installation follows, and how it stays on a major version while the next one
ships.

Companion to [the parent-project pattern](./parent-project-pattern.md).

---

## The lines

| Branch | Major | Releases (git tags) |
|---|---|---|
| `main` | **5.x**, Vocion 5.0 onward | `v5.y.z`, by semantic-release on every green CI |
| `4.x` | **4.x**, the previous major, still maintained | `v4.y.z`, by semantic-release on every green CI |
| `next` | the major after the current one, when one is being built | `vN.0.0-rc.M` on the `next` channel |

`4.x` was cut from `main` on 2026-10-07 at `0724ad10`, the last commit before Vocion 5.0. Every
4.x release after that is tagged from the `4.x` branch.

A release is a git tag (`v4.33.0`) on a commit of its line, and a GitHub release with notes. There
is no npm package: an installation pins a **commit**, and the tag tells it which commits are
releases.

## Staying on 4.x

Vocion 5.0 changes the navigation (an app rail with a workspace picker per app) and adds a personal
workspace for every member. An installation that is not ready for that stays on 4.x, keeps getting
fixes, and moves to 5.x when it chooses.

1. **Pick the release.** The newest 4.x release:

   ```bash
   git ls-remote --tags https://github.com/vocion/vocion-core.git 'v4.*' | sort -t/ -k3 -V | tail -2
   ```

   Use the commit on the `^{}` line: that is the commit the tag points at.
2. **Pin that commit.**
   - A `vocion-core` submodule: `git -C vocion-core fetch origin 4.x --tags && git -C vocion-core checkout v4.y.z`, then commit the submodule.
   - A file that names the commit (for example `CORE_REF`): write the full 40-character commit.
3. **Point any bump automation at `4.x`.** A job that moves the pin to a branch head must follow
   `4.x`. One that follows `main` moves the installation to 5.x on its next run.
4. **Taking 4.x fixes later** is the same steps with a newer `v4.y.z`.

A 4.x installation that runs the 4.x engineering runner pins its image as this page on the `4.x`
branch says; 5.x ships no runner.

A fix needed on 4.x is a pull request against `4.x`. A fix needed on both lines lands on `main`
first and is cherry-picked to `4.x`.

## Moving to 5.x

Pin a `v5.y.z` commit from `main`, apply the workspace, and read the 5.0 release notes. The
database migrations are additive, so returning to the 4.x pin works without a restore, with one
exception: the migration that removes the old engineering plugin deletes what it kept (its
records, the `engine_run` table, stored `app-login` sign-ins), and a 4.x pin does not get them
back.

## Following a line

- **A pin bumped by hand** stays where it is until someone moves it.
- **A bump bot** follows what it is pointed at. Prefer a release over a branch head: a release
  passed CI and has a name to roll back to.
  - `latest`: the newest release on any line, which is the current major (5.x).
  - `latest-4`: the newest 4.x release. Stays on 4.x.
  - A branch (`main`, `4.x`, `next`): every commit that lands, released or not.
