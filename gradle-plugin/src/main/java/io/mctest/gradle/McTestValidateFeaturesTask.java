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
 * Checks a project's features file by shelling out to {@code mc-test validate-features}
 * (commandcenter spec/50 §4.1): ids unique, every {@code how} resolves (macro calls through
 * GuideCheck, test files load), approval pins unchanged, and with {@code --guide} the guide's
 * boxes ↔ expectations both ways. Fails the build on any error the CLI reports.
 *
 * <p>Like the other tasks, the Node engine stays the single source of truth — this is a thin
 * front door. Never cacheable: GuideCheck also reads the macro folders and test files the
 * features file names, which Gradle doesn't track.
 */
@DisableCachingByDefault(because = "Reads the macros, test files and guides the features file names, which are not tracked inputs")
public abstract class McTestValidateFeaturesTask extends DefaultTask {

    @Input
    public abstract Property<String> getNodeExecutable();

    /** Explicit runner {@code cli.js}; auto-detected from the project tree when unset. */
    @Internal
    public abstract RegularFileProperty getRunnerCli();

    /** Project dir — the runner's working directory + root of CLI auto-detection. */
    @Internal
    public abstract DirectoryProperty getProjectDir();

    /** The features file; unset → the CLI's default, {@code mc-test/features.yml} under the project dir. */
    @Internal
    @Option(option = "features", description = "The features file to check (default mc-test/features.yml).")
    public abstract RegularFileProperty getFeatures();

    /** Test guides whose boxes must cite expectations; relative to the features project root, or absolute. */
    @Input
    @Optional
    @Option(option = "guide", description = "A test guide (.md) whose boxes ↔ expectations are checked both ways. Repeatable.")
    public abstract ListProperty<String> getGuides();

    private final ExecOperations exec;

    @Inject
    public McTestValidateFeaturesTask(ExecOperations exec) {
        this.exec = exec;
    }

    @TaskAction
    public void run() {
        File projectDir = getProjectDir().get().getAsFile();
        File cli = CliSupport.resolveRunnerCli(projectDir, getRunnerCli().isPresent() ? getRunnerCli().get().getAsFile() : null);

        List<String> cmd = new ArrayList<>();
        cmd.add(getNodeExecutable().get());
        cmd.add(cli.getAbsolutePath());
        cmd.add("validate-features");
        if (getFeatures().isPresent()) {
            cmd.add(getFeatures().get().getAsFile().getAbsolutePath());
        }
        List<String> guides = getGuides().getOrElse(List.of());
        if (!guides.isEmpty()) {
            cmd.add("--guide");
            cmd.add(String.join(",", guides));
        }

        getLogger().lifecycle("mc-test: {}", String.join(" ", cmd));
        int code = exec.exec(spec -> {
            spec.commandLine(cmd);
            spec.setWorkingDir(projectDir);
            spec.setIgnoreExitValue(true);
        }).getExitValue();

        if (code != 0) {
            throw new GradleException("mc-test validate-features found errors (exit " + code + ").");
        }
    }
}
