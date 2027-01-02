import javax.xml.parsers.DocumentBuilderFactory
import javax.xml.xpath.XPathFactory
import javax.xml.xpath.XPathNodes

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

fun thirdParty(): List<String> {
    val parser = DocumentBuilderFactory.newDefaultInstance().apply {
        setFeature("http://apache.org/xml/features/disallow-doctype-decl", true)
    }.newDocumentBuilder()
    val xpath = XPathFactory.newDefaultInstance().newXPath()
    fun licenses(id: String): List<String> {
        val pom = configurations.detachedConfiguration(dependencies.create("$id@pom")).singleFile
        val xml = parser.parse(pom)
        val names = xpath.evaluateExpression("/project/licenses/license/name", xml, XPathNodes::class.java)
        if (names.size() == 0) {
            val parent = listOf("groupId", "artifactId", "version").map { xpath.evaluate("/project/parent/$it", xml) }
            check(parent.none { it.isBlank() }) { "$id 的 POM 没有声明许可证，也没有完整的父 POM 坐标" }
            return licenses(parent.joinToString(":"))
        }
        return names.map {
            when (val name = it.textContent.trim()) {
                "The Apache Software License, Version 2.0", "The Apache License, Version 2.0",
                "Apache License, Version 2.0", "Apache 2.0", "Apache-2.0" -> "Apache-2.0"
                "The MIT License", "MIT" -> "MIT"
                "BSD-3-Clause" -> name
                else -> error("无法识别 $id 的许可证 $name")
            }
        }
    }
    // 只查 jar 和 aar 会漏掉只发布元数据的库。
    val graph = configurations["releaseRuntimeClasspath"].incoming.resolutionResult
    graph.allDependencies.filterIsInstance<UnresolvedDependencyResult>().firstOrNull()?.let {
        error("无法解析安卓依赖 ${it.requested}")
    }
    return graph.allComponents.mapNotNull { it.id as? ModuleComponentIdentifier }.map {
        val library = "${it.group}:${it.module}"
        val ids = licenses("$library:${it.version}").sorted()
        "$library ${ids.joinToString(" ")}"
    }.sorted()
}

run {
    val file = rootProject.file("third-party.txt")
    val entries = providers.provider { thirdParty() }
    tasks.register("writeThirdParty") {
        doLast { file.writeText(entries.get().joinToString("\n", postfix = "\n")) }
    }
    tasks.register("checkThirdParty") {
        doLast {
            val expected = entries.get()
            val actual = if (file.exists()) file.readLines() else emptyList()
            check(actual == expected) {
                "安卓依赖名单不一致，缺少 ${expected - actual}，多出 ${actual - expected}。" +
                    "请在 android 目录运行 ./gradlew :app:writeThirdParty"
            }
        }
    }
}
