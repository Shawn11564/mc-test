package io.mctest.gradle;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import javax.inject.Inject;
import org.gradle.api.DefaultTask;
import org.gradle.api.GradleException;
import org.gradle.api.file.DirectoryProperty;
import org.gradle.api.file.RegularFileProperty;
import org.gradle.api.provider.Property;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.Internal;
import org.gradle.api.tasks.Optional;
import org.gradle.api.tasks.TaskAction;
import org.gradle.api.tasks.options.Option;
import org.gradle.process.ExecOperations;
import org.gradle.work.DisableCachingByDefault;

/**
 * Writes the last mc-test run's code coverage as an {@code .exec} IntelliJ can show, by shelling out to
 * {@code mc-test coverage export --ide} (commandcenter spec/50 §4.3). IntelliJ's Run › Show Coverage Data runs
 * JaCoCo's own analyzer over the module's compiled classes, so only bytes that ran show: a Fabric mod's classes are
 * remapped and never match as recorded. The runner re-keys the hits onto this module's {@code build/classes/java/main}
 * method by method; this task picks that folder, builds it first, and prints where to add the file.
 *
 * <p>Needs a run with coverage first: a target's {@code coverage: { includes }} in mc-test.yml, or {@code --coverage}.
 * Never cacheable: it reads the last run's report, which Gradle doesn't track.
 */
@DisableCachingByDefault(because = "Reads the last mc-test run's coverage, which is not a tracked input")
public abstract class McTestCoverageIdeTask extends DefaultTask {

    @Input
    public abstract Property<String> getNodeExecutable();

    /** Explicit runner {@code cli.js}; auto-detected from the project tree when unset. */
    @Internal
    public abstract RegularFileProperty getRunnerCli();

    /** Project dir — the runner's working directory + root of CLI auto-detection. */
    @Internal
    public abstract DirectoryProperty getProjectDir();

    /** Where {@code mcTest} wrote results.json (its {@code reportDir}). */
    @Internal
    public abstract DirectoryProperty getReportDir();

    /** The module's compiled classes, as IntelliJ sees them (default {@code build/classes/java/main}). */
    @Internal
    public abstract DirectoryProperty getClassesDir();

    /** The {@code .exec} to write. */
    @Internal
    public abstract RegularFileProperty getOutputExec();

    @Input
    @Optional
    @Option(option = "target", description = "The target whose coverage to export, when the run had several.")
    public abstract Property<String> getTarget();

    private final ExecOperations exec;

    @Inject
    public McTestCoverageIdeTask(ExecOperations exec) {
        this.exec = exec;
    }

    @TaskAction
    public void run() {
        File projectDir = getProjectDir().get().getAsFile();
        File cli = CliSupport.resolveRunnerCli(projectDir, getRunnerCli().isPresent() ? getRunnerCli().get().getAsFile() : null);
        File out = getOutputExec().get().getAsFile();

        List<String> cmd = new ArrayList<>();
        cmd.add(getNodeExecutable().get());
        cmd.add(cli.getAbsolutePath());
        cmd.add("coverage");
        cmd.add("export");
        cmd.add("--ide");
        cmd.add(getClassesDir().get().getAsFile().getAbsolutePath());
        cmd.add("--report");
        cmd.add(getReportDir().get().getAsFile().getAbsolutePath());
        cmd.add("--out");
        cmd.add(out.getAbsolutePath());
        if (getTarget().isPresent()) {
            cmd.add("--target");
            cmd.add(getTarget().get());
        }

        getLogger().lifecycle("mc-test: {}", String.join(" ", cmd));
        int code = exec.exec(spec -> {
            spec.commandLine(cmd);
            spec.setWorkingDir(projectDir);
            spec.setIgnoreExitValue(true);
        }).getExitValue();

        if (code != 0) {
            throw new GradleException("mc-test coverage export failed (exit " + code + "). Run mcTest with coverage first "
                    + "(a target's coverage: { includes } in mc-test.yml).");
        }
        getLogger().lifecycle("In IntelliJ: Run › Show Coverage Data… › + › {}", out.getAbsolutePath());
    }
}
