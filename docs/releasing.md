# Releasing

A release is one file, `agent-company-vX.Y.Z.tar.gz`, with `SHA256SUMS` next to it: the engine, the web app (`web/`) and the signed Android app (`apk/agent-company.apk`, with `apk/app-release.json`). `scripts/release.sh` builds it, and the [release-build](../.github/workflows/release-build.yml) workflow runs that script on GitHub Actions, so no server needs the Android SDK or the signing key.

| Started by | Version | Result |
|---|---|---|
| A manual run on `main` | `vX.Y.Z-next.<sha>`, after the latest tag | An artifact of the run |
| Pushing a tag `vX.Y.Z` on a commit of `main` | `vX.Y.Z` | An artifact, and a draft GitHub Release |

The run fails when the APK is not signed with the expected key (`HIVECODE_APK_KEY_HASH` in the workflow), so an APK that phones would refuse never gets out. The run's summary shows `app-release.json`: the version code and the key's hash.

## The signing key

Two repository secrets hold it. Someone with write access to the repository uploads them, once, from the computer that has the key, with [`gh`](https://cli.github.com) signed in. Never copy the key to a company's server or into a chat.

```sh
base64 < release.jks | gh secret set ANDROID_KEYSTORE_BASE64 -R hivecode-app/hive-code
gh secret set ANDROID_KEY_PROPERTIES -R hivecode-app/hive-code < key.properties
```

`key.properties` is the file `packages/app/tool/make_keystore.sh` writes next to the key: `storePassword`, `keyAlias` and `keyPassword`. The workflow replaces its `storeFile`.

- **Keep a copy of both files outside GitHub.** Secrets cannot be read back, and without the key no update can be installed over the app people already have.
- **Another key is another app for Android.** A phone with the old app must uninstall it first. The new hash goes into `HIVECODE_APK_KEY_HASH`, and each server needs `install.sh` again, which adds the hash to `hq`'s passkey origins.
- **Anyone with write access to the repository can run a workflow that reads repository secrets.** An admin can narrow that: move both secrets to an environment that only `main` and `v*` tags may use, and add `environment: <name>` to the `build` job.

The APK is the generic app (`app.hivecode`, without Firebase), so no `google-services.json` is needed.

## A build between releases

```sh
gh workflow run release-build.yml -R hivecode-app/hive-code --ref main
gh run list -R hivecode-app/hive-code --workflow release-build.yml -L 1
gh run watch <run id> -R hivecode-app/hive-code
```

On the server that should get it:

```sh
gh run download <run id> -R hivecode-app/hive-code -D ~/hive-install
company update --from-tarball ~/hive-install/agent-company-<version>/agent-company-<version>.tar.gz
```

## A release

1. Update `CHANGELOG.md` in a pull request, and merge it.
2. Tag the commit on `main` and push the tag: `git tag -a vX.Y.Z -m "Hive Code X.Y.Z" <sha>`, then `git push origin vX.Y.Z`.
3. When the run ends, read the draft release, write its notes and publish it.
4. On a server: `company update vX.Y.Z`.

## How the phone gets the update

`company update` unpacks the file into `engine/<version>` and switches `engine/current` to it. `hq` reads `engine/current/apk/app-release.json` (`appReleaseDir`), offers the app a newer version code, and serves the APK itself. `/agent-company.apk` on the server's address serves the same file for a first install. The version code comes from the number of commits on `main`, so a later build is always newer.

Rolling back the server (`company update <older version>`) does not downgrade a phone that already updated: Android refuses a lower version code.

A server that runs from a checkout and deploys with `scripts/deploy.sh app` still builds its own APK into `/var/www/hq-app` ([deploy/README.md](../deploy/README.md)).
