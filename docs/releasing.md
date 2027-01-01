# Releasing

A release is one file, `agent-company-vX.Y.Z.tar.gz`, with `SHA256SUMS` next to it: the engine, the web app (`web/`) and the signed Android app (`apk/agent-company.apk`, with `apk/app-release.json`). `scripts/release.sh` builds it, and the [release-build](../.github/workflows/release-build.yml) workflow runs that script on GitHub Actions, so no server needs the Android SDK or the signing key.

| Started by | Version | Result |
|---|---|---|
| A manual run on `main` | `vX.Y.Z-next.<sha>`, after the latest tag | An artifact of the run |
| Pushing a tag `vX.Y.Z` on a commit of `main` | `vX.Y.Z` | An artifact, and a draft GitHub Release |

The workflow has two jobs, so that the signing key is never next to code from outside the repository:

| Job | Runs | Key | Cache |
|---|---|---|---|
| `build` | Flutter, Gradle and all they download: the web app and an APK with a debug signature (`release.sh --build-app`) | No secrets | Flutter SDK, pub packages, `~/.gradle` |
| `sign` | `apksigner` with the release key, the checks, and the packing (`release.sh --app`) | Yes | None (`cache-mode: none`) |

Do not add an action, a package install or a cache to `sign`. The cache that `build` restores still decides what gets signed, so only this workflow may write caches on `main`: `company-ci` and any other workflow that runs on `main` must have `cache-mode: read` or `none` (a fixed value: GitHub rejects an expression there). [GitHub's rules](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache) keep the caches of pull requests and other branches out.

The run fails when the APK is not signed with the expected key (`HIVECODE_APK_KEY_HASH` in the workflow), so an APK that phones would refuse never gets out. The run's summary shows `app-release.json`: the version code and the key's hash.

## The signing key

Two repository secrets hold it. Someone with write access to the repository uploads them, once, from the computer that has the key, with [`gh`](https://cli.github.com) signed in. Never copy the key to a company's server or into a chat.

```sh
base64 < release.jks | gh secret set ANDROID_KEYSTORE_BASE64 -R hivecode-app/hive-code
gh secret set ANDROID_KEY_PROPERTIES -R hivecode-app/hive-code < key.properties
```

`key.properties` is the file `packages/app/tool/make_keystore.sh` writes next to the key: `storePassword`, `keyAlias` and `keyPassword`. The workflow replaces its `storeFile`.

- **Keep a copy of both files outside GitHub.** Secrets cannot be read back, and without the key no update can be installed over the app people already have.
- **Another key is another app for Android.** A phone with the old app must uninstall it first. The new hash goes into `HIVECODE_APK_KEY_HASH`, and each server needs `install.sh` again after the update: it replaces the app's passkey origin in `hq` with the new key's, so passkeys stop working in an app signed with the old one.
- **Anyone with write access to the repository can run a workflow that reads repository secrets.** An admin can narrow that: move both secrets to an environment that only `main` and `v*` tags may use, and add `environment: <name>` to the `sign` job.

The APK is the generic app (`app.hivecode`, without Firebase), so no `google-services.json` is needed. Its notifications use the server's own Web Push key ([0003](decisions/0003-notifications-without-firebase.md)).

## A build between releases

```sh
gh workflow run release-build.yml -R hivecode-app/hive-code --ref main
gh run list -R hivecode-app/hive-code --workflow release-build.yml -L 1
gh run watch <run id> -R hivecode-app/hive-code
```

On the server that should get it:

```sh
gh run download <run id> -R hivecode-app/hive-code -p 'agent-company-*' -D ~/hive-install
company update --from-tarball ~/hive-install/agent-company-<version>/agent-company-<version>.tar.gz
```

- **Do not run a plain `company update` on that server until the next release is out.** It installs the highest tag, which is older than the `-next` build, on a database the newer engine may have migrated.
- **A server that was installed without an APK** needs `install.sh` again after its first update with one, so that `hq` accepts passkeys from the app.

## A release

1. Update `CHANGELOG.md` in a pull request, and merge it.
2. Run the workflow by hand on `main`, and wait until it is green. This proves that the commit builds and the key is right before anything is public.
3. Tag that same commit and push the tag: `git tag -a vX.Y.Z -m "Hive Code X.Y.Z" <sha>`, then `git push origin vX.Y.Z`.
4. As soon as the run ends, read the draft release, write its notes and publish it.
5. On a server: `company update vX.Y.Z`.

Between steps 3 and 4 the tag is public and its release is not. A server that runs `company update` then installs the engine from the source, without the web app and the APK. So publish right away, and if the tag's run fails and a rerun does not fix it, delete the tag (`git push origin :refs/tags/vX.Y.Z`) and any draft of it before you try again.

## How the phone gets the update

`company update` unpacks the file into `engine/<version>` and switches `engine/current` to it. `hq` reads `engine/current/apk/app-release.json` (`appReleaseDir`), offers the app a newer version code, and serves the APK itself. `/agent-company.apk` on the server's address serves the same file for a first install. The version code comes from the number of commits on `main`, so a later build is always newer.

Rolling back the server (`company update <older version>`) does not downgrade a phone that already updated: Android refuses a lower version code.

A server that runs from a checkout and deploys with `scripts/deploy.sh app` still builds its own APK into `/var/www/hq-app` ([deploy/README.md](../deploy/README.md)).
