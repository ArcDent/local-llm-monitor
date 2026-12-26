plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose)
    alias(libs.plugins.serialization)
}

android {
    namespace = "llmon.app"
    compileSdk = 37
    defaultConfig {
        applicationId = "llmon.app"
        minSdk = 34
        targetSdk = 36
        versionName = providers.gradleProperty("versionName").getOrElse("0.0.0-dev")
        versionCode = providers.gradleProperty("versionCode").getOrElse("1").toInt()
    }
    buildTypes {
        debug { applicationIdSuffix = ".dev" }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
        // 装到手机上看手感、量占用用的：假数据，优化和正式版一样。
        create("sample") {
            initWith(getByName("release"))
            applicationIdSuffix = ".debug"
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += "release"
        }
    }
    buildFeatures { compose = true }
    // AndroidX 已去掉这个库的调试符号，不要求本机再装 NDK 处理一次。
    packaging.jniLibs.keepDebugSymbols.add("**/libandroidx.graphics.path.so")
    sourceSets {
        named("release") { kotlin.directories.add("src/github/java") }
        named("sample") {
            kotlin.directories.addAll(listOf("src/shared/java", "src/github/java"))
            assets.directories.add("src/test/resources/baseline")
        }
        named("test") { kotlin.directories.addAll(listOf("src/shared/java", "src/sample/java")) }
    }
    testOptions { unitTests.isIncludeAndroidResources = true }
}

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.foundation)
    implementation(libs.activity.compose)
    implementation(libs.lifecycle.runtime)
    implementation(libs.coroutines)
    implementation(libs.serialization)
    implementation(libs.okhttp)
    implementation(libs.datastore)
    implementation(libs.work)
    implementation(libs.camera.camera2)
    implementation(libs.camera.lifecycle)
    implementation(libs.camera.compose)
    implementation(libs.zxing)
    testImplementation(libs.okhttp.server)
    testImplementation(libs.okhttp.tls)
    testImplementation(libs.work.test)
    testImplementation(libs.junit)
    testImplementation(libs.robolectric)
    testImplementation(libs.compose.test)
}

tasks.withType<Test>().configureEach {
    // Robolectric 在用户目录里建锁，测试进程只能写构建目录，仍从本机 Maven 缓存读运行包。
    systemProperty("maven.repo.local", "${System.getProperty("user.home")}/.m2/repository")
    systemProperty("user.home", layout.buildDirectory.get().asFile.absolutePath)
    jvmArgs("--add-exports=java.base/jdk.internal.access=ALL-UNNAMED")
    maxHeapSize = "2g"
}
