// The JVM half of `mc-test dev`'s hot swap (docs/DEV_SESSIONS.md): a -javaagent jar, the same for
// every server and client. No Minecraft, no loader, no MCTP: it manages a process the dev session
// started, and nothing else ever loads it.

dependencies {
    testImplementation(platform("org.junit:junit-bom:5.10.2"))
    testImplementation("org.junit.jupiter:junit-jupiter")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

// A server's JVM refuses to start on an agent newer than itself.
tasks.compileJava {
    options.release.set(8)
    options.compilerArgs.add("-Xlint:-options")
}

tasks.jar {
    archiveFileName.set("mc-test-hotswap.jar")
    manifest {
        attributes(
            "Premain-Class" to "io.mctest.hotswap.HotSwapAgent",
            "Can-Redefine-Classes" to "true",
            "Can-Retransform-Classes" to "true",
        )
    }
}

// The test JVM runs with the real jar as its agent.
tasks.test {
    dependsOn(tasks.jar)
    val jar = tasks.jar.flatMap { it.archiveFile }
    val dir = layout.buildDirectory.dir("tmp/agent")
    doFirst {
        dir.get().asFile.mkdirs()
        // As Forge and NeoForge start theirs.
        jvmArgs("-Djava.net.preferIPv6Addresses=system")
        jvmArgs("-javaagent:${jar.get().asFile}=${dir.get().asFile}")
        systemProperty("hotswap.dir", dir.get().asFile.path)
    }
}
