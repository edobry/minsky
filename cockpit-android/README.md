# Cockpit for Android

A thin Android app that opens `minsky://` links in the Cockpit. Tap a link to a task, ask,
conversation or PR in any app on the phone and it opens on that page in the Cockpit, full-screen.

It is a [Trusted Web Activity](https://developer.chrome.com/docs/android/trusted-web-activity)
(TWA): Chrome renders the Cockpit's own web UI, with no address bar, once Chrome has confirmed the
app and the Cockpit belong together. The Cockpit itself is always the web UI, and there is no copy
of it inside the app. The only native screens are the updater's "Update available" prompt (see
[Updates](#updates)) and the message shown
[when the Cockpit does not answer](#when-the-cockpit-does-not-answer).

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

## When the Cockpit does not answer

Every launch first asks the Cockpit for `/.well-known/assetlinks.json`, and opens Chrome as soon as
anything answers. Without that check, an address that never answers leaves Chrome on the launch logo
with no message.

- **No connection within 6 seconds**, or an immediate failure where nothing answered (refused,
  unknown name, no network), shows **Can't reach the Cockpit**. For a
  `*.ts.net` address it says to check Tailscale, with an **Open Tailscale** button if that app is
  installed. For any other address it says to check the internet connection.
- **The host answered but the exchange failed** (failed secure connection, dropped connection, or a
  reply that is not HTTP) shows **The connection failed**, with no **Open Tailscale** button.
- **Connected, but no reply within 6 seconds** shows **The Cockpit is slow to answer**. The app keeps
  listening for up to 30 seconds and opens the Cockpit if the reply comes.
- **HTTP 502, 503 or 504** shows **The Cockpit isn't running**: the host answered, but nothing behind
  it did. Any other status counts as an answer and opens the Cockpit.

**Try again** repeats the check, and so does coming back to the screen from another app. A link still
opens its own page after a retry. **Open the Cockpit anyway** skips the check. The Cockpit on a
tailnet has no public address, so there is nothing to fall back to.

`adb logcat -s CockpitLaunch` shows each result and how long it took.

Not handled yet: losing the connection after the Cockpit has opened.

## System bars and splash

The status bar, the navigation (gesture) bar and the launch splash use the Cockpit's dark page
background, `#020202` (`oklch(0.078 0 0)`, the `.dark` `--background` token in
`src/cockpit/web/index.css`). It is one resource, `cockpit_background` in
`app/src/main/res/values/colors.xml`; change it there if the Cockpit's background changes.

The colours are set as `meta-data` on `CockpitLauncherActivity`. Left unset, android-browser-helper
paints every bar white, which is what version 0.1.0 shipped with. The splash shows the Minsky mark
(`res/drawable/splash_mark.xml`, the same path as `assets/icon/minsky-icon.svg`) until the
Cockpit's first paint. While the app checks that the Cockpit answers, it shows the same mark itself
(`res/layout/activity_launch.xml`). The library hands the image to Chrome through a non-exported `FileProvider`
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
  there is a network. An update check never delays a launch.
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
- **Notifies when the Cockpit is already open.** Tapping the icon of an app whose Cockpit is still
  open only brings that screen back, so the launch prompt would not appear. The app also posts one
  "Update available" notification per new version; tapping it opens the same prompt. On Android 13
  and later this needs notification permission, which the prompt asks for once, the first time you
  choose Not now without ticking automatic installs.
- **Installs without asking only where Android allows it.** With that box ticked, Android 12 or
  later, and the screen off, the background check installs the update without Android's
  "Do you want to update this app?" dialog. Android allows that only when this app installed the
  current copy itself, so the first update after installing from the browser still asks you to
  confirm; later ones do not.

### Google Play Protect warnings

Google Play Protect judges privately built APKs on its own, and what it shows has varied:

- **On the Android 14 test emulator** it showed **App scan recommended** for every new version,
  including updates the app installs in the background: the install waits until someone answers,
  and the dialog is on screen at the next unlock. The choices are **Scan app**, which sends the APK
  to Google, and **More details → Install without scanning**. Turning off Play Protect's APK
  upload did not stop the prompt, so expect one tap per update even with automatic installs on.
- **On a physical phone** the first install of 0.2.0 drew a stronger warning that flagged the app
  as harmful and blocked it until the user chose to install anyway. Play Protect gave no reason,
  and what triggered it has not been established.

The app does not suppress or get around either warning, or Android's own install confirmation.
To ask Google to review a classification, its Play Protect appeal asks for the package name
(`dev.minsky.cockpit`) and the APK's SHA-256, which the install page lists.

### Permissions

The updater adds four permissions:

- `REQUEST_INSTALL_PACKAGES`: lets the app ask Android to install its own update. Android also
  requires you to turn on **Install unknown apps** for Minsky; the prompt opens that
  setting the first time. If you would rather not, **Download from the install page instead**
  opens the page in the browser.
- `UPDATE_PACKAGES_WITHOUT_USER_ACTION` (Android 12+): without it, Android shows its install
  dialog even for a self-update you consented to.
- `ACCESS_NETWORK_STATE`: Android requires it for a background job that waits for a network.
- `POST_NOTIFICATIONS` (Android 13+): the "Update available" notification.

None of them is a prompt except notifications.

`adb logcat -s CockpitUpdater` shows each check and, for a rejected release, which check failed.

### Publishing a release

1. Raise the version: `-PcockpitVersionCode=<n> -PcockpitVersionName=<x.y.z>`, or edit the
   defaults in `app/build.gradle.kts`. Sign with the same key as every earlier release.
2. Generate the manifest from the signed APK, which reads every field from the file:

   ```sh
   bun scripts/android/make-update-manifest.ts \
     --apk minsky-cockpit-<x.y.z>.apk --out update.json
   ```

3. Put the APK and `update.json` on the install page, APK first, so a phone never reads a
   manifest whose file is missing. Phones pick it up at their next check.

Not handled yet: the manifest itself is not signed (an attacker who could serve one could still
only offer an APK signed with your key), and there is no way to withdraw a release a phone has
already installed other than publishing a higher version.

## Launcher icon

The launcher label is **Minsky** (`app_name`): "Minsky Cockpit" was cut off under the icon.

The icon is the Minsky mark from `assets/icon/minsky-icon.svg`, built from repository resources;
nothing is added at build time.

- **Android 8 and later** use an adaptive icon (`res/mipmap-anydpi-v26/ic_launcher.xml`): the cyan
  mark (`#00BFD8`) on near-black (`#080808`, from `assets/icon/minsky-icon-on-dark.svg`). The mark
  is scaled so its smallest enclosing circle has a 24dp radius on the 108dp canvas, about 45dp
  tall, close to Android's 48dp logo size and inside the 66dp area every launcher mask keeps.
- **Themed icons (Android 13+)** use the `<monochrome>` layer, the same mark as a silhouette, so the
  launcher tints it like neighbouring icons: a light mark on a dark tile in dark mode, a dark mark
  on a light tile in light mode.
- **Android 7.x** uses `res/mipmap/ic_launcher.xml`, a vector rounded square with the mark at the
  same proportion.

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
