package devfixture;

import io.mctest.agent.core.McTestFixtureProvider;
import io.mctest.agent.core.McTestStateProvider;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * The mod the modded dev-session lanes edit: a build number to change, and notes a check can leave
 * behind. It uses no Minecraft class, so one jar runs on every loader and version.
 */
public final class DevFixture implements McTestStateProvider, McTestFixtureProvider {

    private static final String BUILD = "one";
    /** Static: the agent asks ServiceLoader for a new provider each time. */
    private static final AtomicInteger NOTES = new AtomicInteger();

    @Override
    public Object query(String query, Map<String, Object> args) {
        return switch (query) {
            case "dev.build" -> BUILD;
            case "dev.notes" -> NOTES.get();
            case "dev.worth" -> worth(10);
            default -> throw new IllegalArgumentException("unknown query " + query);
        };
    }

    private static int worth(int n) {
        return n * 2;
    }

    @Override
    public boolean supports(String fixture) {
        return fixture.startsWith("dev.");
    }

    @Override
    public Object apply(String fixture, Map<String, Object> args) {
        switch (fixture) {
            case "dev.addNote" -> NOTES.incrementAndGet();
            case "dev.clearNotes" -> NOTES.set(0);
            default -> throw new IllegalArgumentException("unknown fixture " + fixture);
        }
        return null;
    }

    /** Nothing: a note outlives the check that left it. */
    @Override
    public void undo(String handle) {}
}
