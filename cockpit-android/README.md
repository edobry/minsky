# Cockpit for Android

A thin Android app that opens `minsky://` links in the Cockpit. Tap a link to a task, ask,
conversation or PR in any app on the phone and it opens on that page in the Cockpit, full-screen.

It is a [Trusted Web Activity](https://developer.chrome.com/docs/android/trusted-web-activity)
(TWA): Chrome renders the Cockpit's own web UI, with no address bar, once Chrome has confirmed the
app and the Cockpit belong together. There is no native UI and no copy of the Cockpit inside the
app.

## How a link travels

1. The app is the only handler for the `minsky` scheme. It does **not** claim any `http`/`https`
   URL, so a Cockpit web link tapped elsewhere still opens in the browser.
2. The app opens `<origin>/open?uri=<the link, percent-encoded>`. The origin is fixed when the app
   is built; nothing in a link can change the host, port or scheme that opens.
3. The Cockpit's `/open` page resolves the link with the same codec the desktop tray uses
   (`minskyUriToPath`) and replaces itself with the entity's page. A link it cannot resolve shows
   "Can't open that link" and goes nowhere.

A link that arrives while the Cockpit is already open replaces the page in the same window rather
than opening a second one.

## Prerequisites

- JDK 17 and the Android SDK (platform 36, build tools). Android Studio provides both; so does
  the command-line SDK (`sdkmanager "platforms;android-36" "build-tools;35.0.0" platform-tools`).
- A Cockpit reachable from the phone over **HTTPS** at a stable origin. Chrome only verifies a TWA
  against an HTTPS origin, and the Cockpit daemon serves plain HTTP on loopback, so put HTTPS in
  front of it. On a tailnet:

  ```sh
  tailscale serve --bg --https=9443 http://127.0.0.1:3737
  ```

  This listener is visible on the tailnet only. Do not use `tailscale funnel` for the Cockpit:
  Funnel publishes to the internet.

## Build

```sh
cd cockpit-android
./gradlew -PcockpitOrigin=https://<node>.<tailnet>.ts.net:9443 :app:assembleDebug
```

`cockpitOrigin` is required and must be `https://host` or `https://host:port`, with no path. The
build fails otherwise. You can also set it in `~/.gradle/gradle.properties`.

Checks:

```sh
./gradlew -PcockpitOrigin=… :app:testDebugUnitTest :app:lintDebug
```

Lint fails the build on any API call above `minSdk` (24).

## Sign

A debug build is signed with your machine's debug key (`~/.android/debug.keystore`). For a
build you keep, make a release key **outside the repository** and point the build at a properties
file holding its details:

```sh
keytool -genkeypair -v -keystore ~/keys/cockpit.jks -alias cockpit \
  -keyalg RSA -keysize 4096 -validity 10000
```

```properties
# ~/keys/cockpit-signing.properties (never commit this or the keystore)
storeFile=/Users/<you>/keys/cockpit.jks
storePassword=…
keyAlias=cockpit
keyPassword=…
```

```sh
./gradlew -PcockpitOrigin=… -PcockpitSigningProperties=$HOME/keys/cockpit-signing.properties \
  :app:assembleRelease
```

## Pair the Cockpit with the app

Chrome shows the Cockpit without an address bar only if the origin serves a Digital Asset Links
file naming this app and its signing certificate. Get the certificate's SHA-256 fingerprint:

```sh
keytool -list -v -keystore ~/.android/debug.keystore -alias androiddebugkey -storepass android \
  | grep SHA256
# or, for an APK you already built:
$ANDROID_HOME/build-tools/35.0.0/apksigner verify --print-certs app/build/outputs/apk/debug/app-debug.apk
```

Then tell the Cockpit (see `docs/configuration-guide.md`, "Pairing the Android app"):

```yaml
cockpit:
  allowedHosts:
    - "<node>.<tailnet>.ts.net"
  androidApp:
    packageName: "dev.minsky.cockpit"
    sha256CertFingerprints:
      - "<SHA-256 from above>"
```

Restart the Cockpit and check the file:

```sh
curl https://<node>.<tailnet>.ts.net:9443/.well-known/assetlinks.json
```

List both the debug and release fingerprints if you install both.

## Install and check

```sh
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -a android.intent.action.VIEW -d 'minsky://task/mt%232865'
```

The task page should open with **no address bar**. If an address bar shows the origin, Chrome did
not verify the pairing. Common causes:

- The fingerprint in the Cockpit config is not the one that signed the installed APK.
- The phone cannot reach the origin (Tailscale is off or the `serve` listener is down).
- Chrome cached an earlier failure. Clear Chrome's storage or reinstall the app.

`adb logcat | grep TwaLauncher` shows the app handing off to Chrome.

When the phone is off the tailnet, the link opens a tab showing the origin that never loads. The
Cockpit has no public address, so there is nothing to fall back to. Reconnect Tailscale and tap
the link again.

## System bars and splash

The status bar, the navigation (gesture) bar and the launch splash use the Cockpit's dark page
background, `#020202` (`oklch(0.078 0 0)`, the `.dark` `--background` token in
`src/cockpit/web/index.css`). It is one resource, `cockpit_background` in
`app/src/main/res/values/colors.xml`; change it there if the Cockpit's background changes.

The colours are set as `meta-data` on `CockpitLauncherActivity`. Left unset, android-browser-helper
paints every bar white, which is what version 0.1.0 shipped with. The splash shows the Minsky mark
(`res/drawable/splash_mark.xml`, the same path as `assets/icon/minsky-icon.svg`) until the
Cockpit's first paint. The library hands the image to Chrome through a non-exported `FileProvider`
that shares only `files/twa_splash/`.

These are app resources, so changing them means building a new APK. Raise `versionCode` in
`app/build.gradle.kts` and sign it with the same key so it installs over the old one.

## Updates

The app updates itself from a release manifest, `update.json`, that you publish next to the APK on
your private install page. Build with its URL:

```sh
./gradlew -PcockpitOrigin=… -PcockpitUpdateManifestUrl=https://<node>.<tailnet>.ts.net:8443/update.json \
  -PcockpitSigningProperties=… :app:assembleRelease
```

Without `cockpitUpdateManifestUrl` the updater is compiled off. Like the origin, the URL is fixed
when the app is built.

### What the app does

- **Checks in the background, never at launch.** Every launch registers a periodic check (every 6
  hours) and, if the last check is over an hour old, one more soon. Android runs them only when
  there is a network. Offline or off the tailnet, the app launches and opens links exactly as
  before.
- **Verifies before it installs.** A newer release is downloaded to app-private storage and kept
  only if every check passes: the manifest names this app; its `versionCode` is higher than the
  installed one; the download's size and SHA-256 match the manifest; Android reads the same
  package and `versionCode` from the APK; and the APK is signed by exactly the certificate that
  signed the installed app, which the manifest must also list. The file is checked again just
  before it is installed. Android separately refuses an update signed by a different key.
- **The installed app's own certificate is the trust anchor.** The manifest and APK URL must be
  HTTPS, the APK must be on the manifest's own host and port, and redirects are not followed, but
  none of that is what makes an update trusted: only your signing key can produce one the app
  will accept.
- **Asks once.** When an update is ready, opening the app from its icon shows "Update available"
  with **Update** and **Not now** (Not now waits a day), and a checkbox, **Install future updates
  automatically**, off until you tick it. A `minsky://` link never shows the prompt.
- **Installs automatically only where Android allows it.** With that box ticked, Android 12 or
  later, and the screen off, the background check installs the update with no dialog. Android
  allows that only when this app installed the current copy itself, so the first update after
  installing from the browser still asks you to confirm; later ones do not. On Android 11 or
  earlier, or without your consent, the update waits for the prompt.

### Permissions

The app declares `REQUEST_INSTALL_PACKAGES`. Android also requires you to turn on **Install
unknown apps** for Minsky Cockpit; the prompt opens that setting the first time. If you would
rather not, **Download from the install page instead** opens the page in the browser.

`adb logcat -s CockpitUpdater` shows each check and, for a rejected release, which check failed.

### Publishing a release

1. Raise the version: `-PcockpitVersionCode=<n> -PcockpitVersionName=<x.y.z>`, or edit the
   defaults in `app/build.gradle.kts`. Sign with the same key as every earlier release.
2. Generate the manifest from the signed APK, which reads every field from the file:

   ```sh
   bun cockpit-android/scripts/make-update-manifest.ts \
     --apk minsky-cockpit-<x.y.z>.apk --out update.json
   ```

3. Put the APK and `update.json` on the install page, APK first, so a phone never reads a
   manifest whose file is missing. Phones pick it up at their next check.

Not handled yet: the manifest itself is not signed (an attacker who could serve one could still
only offer an APK signed with your key), and there is no way to withdraw a release a phone has
already installed other than publishing a higher version.

## Changing where the Cockpit lives

`minsky://` links name an entity, never a host, so links already in tasks, chats and notes keep
working when the Cockpit moves. The expected move is from the tailnet to a Cockpit deployed on
**Railway**. To move:

1. Deploy the Cockpit on Railway behind its HTTPS domain (a Railway-provided domain or a custom
   one), and set `cockpit.androidApp` on that deployment — for example the
   `MINSKY_COCKPIT_ANDROID_PACKAGE` and `MINSKY_COCKPIT_ANDROID_CERT_SHA256` service variables —
   so the new origin serves the same `/.well-known/assetlinks.json`. That route answers without
   sign-in, so the passkey gate on a public deployment does not block Chrome's check.
2. Confirm it: `curl https://<railway-domain>/.well-known/assetlinks.json`.
3. Rebuild the app with `-PcockpitOrigin=https://<railway-domain>` and install it over the old
   one. Same signing key, so the same fingerprint.

Nothing else changes, and none of the shared `minsky://` links need rewriting. Moving the Cockpit
to Railway makes it reachable off the tailnet; that is the point of the move, and it is a
separate decision from this app.

## Not handled yet

- Only Chrome has been checked as the TWA host. Other browsers that support TWAs should work but
  have not been tried.
- No Play Store listing; the first install is by hand. Later versions arrive through the updater
  (see Updates).
