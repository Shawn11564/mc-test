package io.mctest.gradle;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import javax.inject.Inject;
import org.gradle.api.DefaultTask;
import org.gradle.api.GradleException;
import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.provider.ListProperty;
import org.gradle.api.provider.Property;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.Internal;
import org.gradle.api.tasks.Optional;
import org.gradle.api.tasks.TaskAction;
import org.gradle.api.tasks.options.Option;
import org.gradle.process.ExecOperations;
import org.gradle.work.DisableCachingByDefault;

/**
 * Runs a project's APPROVED feature expectations by shelling out to {@code mc-test run --features}
 * (commandcenter spec/50 §4.2): in order, on one boot per target, check macros judged by the
 * runner, by-hand ones listed as skips. Like {@code mcTest}, the freshly built SUT jar is passed
 * via {@code --plugin}; with {@code --agent} nothing boots, so no jar is passed.
 *
 * <p>{@code --at-bench} is deliberately not exposed: it asks a person in the terminal, and a
 * Gradle task has none to give it. Run the CLI directly for that. Never cacheable: it boots a
 * real server (or drives a running one).
 */
@DisableCachingByDefault(because = "Boots an ephemeral Minecraft server or drives a running one; never up-to-date")
public abstract class McTestFeaturesTask extends DefaultTask {

    @Input
    public abstract Property<String> getNodeExecutable();

    /** Explicit runner {@code cli.js}; auto-detected from the project tree when unset. */
    @Internal
    public abstract RegularFileProperty getRunnerCli();

    /** Project dir — the runner's working directory + root of CLI auto-detection. */
    @Internal
    public abstract DirectoryProperty getProjectDir();

    /** Matrix file; passed when it exists (not needed with {@code --agent}). */
    @Internal
    public abstract RegularFileProperty getMatrix();

    /** Where JUnit + results.json are written ({@code --out}). */
    @Internal
    public abstract DirectoryProperty getReportDir();

    /** The SUT jar — wired from the project's jar task output by the plugin. */
    @Internal
    public abstract RegularFileProperty getSutJar();

    /** The features file; unset → the CLI's default, {@code mc-test/features.yml} under the project dir. */
    @Internal
    @Option(option = "features", description = "The features file to run (default mc-test/features.yml).")
    public abstract RegularFileProperty getFeatures();

    @Input
    @Option(option = "target", description = "A matrix target id to run (repeatable); default the configured targets, else the whole matrix.")
    public abstract ListProperty<String> getTargets();

    @Input
    @Optional
    @Option(option = "section", description = "Run only this section's expectations.")
    public abstract Property<String> getSection();

    @Input
    @Optional
    @Option(option = "expectation", description = "Run only this feature's / expectation's expectations (by id).")
    public abstract Property<String> getExpectation();

    @Input
    @Optional
    @Option(option = "agent", description = "Use a bench server that's already running (ws://host:port/mctp) instead of booting one.")
    public abstract Property<String> getAgent();

    private final ExecOperations exec;

    @Inject
    public McTestFeaturesTask(ExecOperations exec) {
        this.exec = exec;
    }

    @TaskAction
    public void run() {
        File projectDir = getProjectDir().get().getAsFile();
        File cli = CliSupport.resolveRunnerCli(projectDir, getRunnerCli().isPresent() ? getRunnerCli().get().getAsFile() : null);
        File outDir = getReportDir().get().getAsFile();

        List<String> cmd = new ArrayList<>();
        cmd.add(getNodeExecutable().get());
        cmd.add(cli.getAbsolutePath());
        cmd.add("run");
        cmd.add("--features");
        if (getFeatures().isPresent()) {
            cmd.add(getFeatures().get().getAsFile().getAbsolutePath());
        }
        if (getMatrix().isPresent() && getMatrix().get().getAsFile().isFile()) {
            cmd.add("--matrix");
            cmd.add(getMatrix().get().getAsFile().getAbsolutePath());
        }
        List<String> targets = getTargets().getOrElse(List.of());
        if (!targets.isEmpty()) {
            cmd.add("--target");
            cmd.add(String.join(",", targets));
        }
        if (getSection().isPresent()) {
            cmd.add("--section");
            cmd.add(getSection().get());
        }
        if (getExpectation().isPresent()) {
            cmd.add("--expectation");
            cmd.add(getExpectation().get());
        }
        if (getAgent().isPresent()) {
            cmd.add("--agent");
            cmd.add(getAgent().get());
        } else if (getSutJar().isPresent()) {
            cmd.add("--plugin");
            cmd.add(getSutJar().get().getAsFile().getAbsolutePath());
        }
        cmd.add("--out");
        cmd.add(outDir.getAbsolutePath());

        getLogger().lifecycle("mc-test: {}", String.join(" ", cmd));
        int code = exec.exec(spec -> {
            spec.commandLine(cmd);
            spec.setWorkingDir(projectDir);
            spec.setIgnoreExitValue(true);
        }).getExitValue();

        if (code == 2) {
            // Refused before anything ran (a features file with errors, nothing approved, no matrix): no report.
            throw new GradleException("mc-test run --features did not run (exit 2); see the error above.");
        }
        if (code != 0) {
            throw new GradleException(
                    "mc-test run --features reported failures (exit " + code + "). JUnit: "
                            + new File(outDir, "junit/results.xml").getAbsolutePath());
        }
    }
}
