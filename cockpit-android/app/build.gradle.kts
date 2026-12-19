import java.net.URI
import java.util.Properties

plugins {
    id("com.android.application")
}

/**
 * The Cockpit origin, validated at configuration time. Only `https://host` or
 * `https://host:port` is accepted — no path, query, fragment or credentials —
 * because the origin is what Chrome verifies against
 * `/.well-known/assetlinks.json`, and a TWA will not run full-screen on plain
 * HTTP. A build without it fails here rather than producing an APK that opens
 * nothing.
 */
fun cockpitOrigin(): String {
    val raw = (findProperty("cockpitOrigin") as String?)?.trim().orEmpty()
    if (raw.isEmpty()) {
        throw GradleException(
            "Set the Cockpit origin: -PcockpitOrigin=https://<node>.<tailnet>.ts.net:<port>"
        )
    }
    val uri = URI(raw)
    val pathOk = uri.rawPath.isNullOrEmpty() || uri.rawPath == "/"
    if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.rawUserInfo != null ||
        !pathOk || uri.rawQuery != null || uri.rawFragment != null
    ) {
        throw GradleException("cockpitOrigin must be https://host[:port] with nothing after it, got: $raw")
    }
    return if (uri.port == -1) "https://${uri.host}" else "https://${uri.host}:${uri.port}"
}

/**
 * The release manifest the updater reads (mt#5465), e.g.
 * https://<node>.<tailnet>.ts.net:8443/update.json. Optional: without it the
 * updater is compiled off and the app never checks. Fixed at build time for the
 * same reason as the origin: nothing at run time can point the updater at
 * another server. Must be https with a host and a path, no query, fragment or
 * credentials.
 */
fun updateManifestUrl(): String {
    val raw = (findProperty("cockpitUpdateManifestUrl") as String?)?.trim().orEmpty()
    if (raw.isEmpty()) return ""
    val uri = URI(raw)
    if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.rawUserInfo != null ||
        uri.rawPath.isNullOrEmpty() || uri.rawPath == "/" || uri.rawQuery != null ||
        uri.rawFragment != null
    ) {
        throw GradleException("cockpitUpdateManifestUrl must be https://host[:port]/path, got: $raw")
    }
    return uri.toString()
}

/**
 * Version, overridable per build (-PcockpitVersionCode / -PcockpitVersionName)
 * so a release can be cut, or a test sequence of successive versions built,
 * without editing this file. Defaults are the current release.
 */
fun intProperty(name: String, default: Int): Int {
    val raw = (findProperty(name) as String?)?.trim().orEmpty()
    if (raw.isEmpty()) return default
    return raw.toIntOrNull()?.takeIf { it > 0 }
        ?: throw GradleException("$name must be a positive integer, got: $raw")
}

/**
 * Release signing comes from a properties file OUTSIDE the repository
 * (-PcockpitSigningProperties=/path/to/signing.properties) holding
 * storeFile, storePassword, keyAlias, keyPassword. Without it a release build
 * is left unsigned; debug builds use the local debug keystore.
 */
fun releaseSigning(): Properties? {
    val path = (findProperty("cockpitSigningProperties") as String?)?.trim().orEmpty()
    if (path.isEmpty()) return null
    val file = file(path)
    if (!file.isFile) throw GradleException("cockpitSigningProperties points at a missing file: $path")
    return Properties().apply { file.inputStream().use { load(it) } }
}

val origin = cockpitOrigin()
val updateUrl = updateManifestUrl()
val signing = releaseSigning()

android {
    namespace = "dev.minsky.cockpit"
    compileSdk = 36

    defaultConfig {
        applicationId = (findProperty("cockpitApplicationId") as String?) ?: "dev.minsky.cockpit"
        minSdk = 24
        targetSdk = 36
        versionCode = intProperty("cockpitVersionCode", 3)
        versionName = (findProperty("cockpitVersionName") as String?)?.trim()?.ifEmpty { null } ?: "0.2.0"

        buildConfigField("String", "COCKPIT_ORIGIN", "\"$origin\"")
        buildConfigField("String", "UPDATE_MANIFEST_URL", "\"$updateUrl\"")
        manifestPlaceholders["cockpitOrigin"] = origin
    }

    signingConfigs {
        if (signing != null) {
            create("release") {
                storeFile = file(signing.getProperty("storeFile"))
                storePassword = signing.getProperty("storePassword")
                keyAlias = signing.getProperty("keyAlias")
                keyPassword = signing.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (signing != null) signingConfig = signingConfigs.getByName("release")
        }
    }

    lint {
        // An API call above minSdk is a crash on older phones, not a style
        // nit: fail the build on it (and on any other lint error).
        abortOnError = true
        error += "NewApi"
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests.isReturnDefaultValues = false
    }
}

dependencies {
    implementation("com.google.androidbrowserhelper:androidbrowserhelper:2.8.0")
    testImplementation("junit:junit:4.13.2")
    // Android's org.json is a stub on the JVM; the manifest parser's tests use the real one.
    testImplementation("org.json:json:20240303")
}
