package io.mctest.agent.core.bench;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import io.mctest.agent.core.EventBus;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** The wire shape of a runner-judged macro run (PROTOCOL.md §7.5): what an agent with {@code benchMacros} sends. */
class MacroEventsTest {

    private static final class QuietHost implements MacroRun.Host {
        @Override
        public String runCommand(String command) {
            return null;
        }

        @Override
        public void show(MacroRun.Level level, String text) {
        }
    }

    private static List<JsonObject> run(MacroEvents events, List<JsonObject> frames, ToldLog told) throws Exception {
        MacroLibrary lib = MacroLibrary.of(Map.of("t.macro", "macro m who\n/tell {who} hi\nexpect {who} told \"hi\"\nend"));
        Map<String, String> builtIns = new HashMap<>(Map.of("me", "Alice"));
        Macro m = lib.get("m");
        MacroRun run = new MacroRun(lib, m, Args.bind(m, List.of("Bob"), builtIns), builtIns, new QuietHost(), told)
                .observe(events);
        run.tick(0);
        told.record("Bob", "§7Alice whispers: hi");
        run.tick(1);
        return frames;
    }

    @Test
    void aRunIsSentAsStartThenStepStartsAndEndsWithTheEvidenceThenOneEnd() throws Exception {
        List<JsonObject> frames = new ArrayList<>();
        EventBus bus = new EventBus(frame -> frames.add(JsonParser.parseString(frame).getAsJsonObject()));
        run(new MacroEvents("mr_1", "s_1", "Alice", "Bob", MacroEvents.STARTED_BY_MCTP, () -> bus), frames, new ToldLog());

        assertEquals(6, frames.size());
        assertEquals("event.macroStart", frames.get(0).get("method").getAsString());
        assertEquals(JsonParser.parseString("""
                {"runId":"mr_1","macro":"m","args":"Bob","title":"m who=Bob","who":"Alice","startedBy":"mctp","where":"t.macro:1"}
                """), data(frames.get(0)));
        assertEquals("event.macroStep", frames.get(1).get("method").getAsString());
        assertEquals(JsonParser.parseString("""
                {"runId":"mr_1","seq":1,"phase":"start","depth":0,"kind":"command","text":"/tell Bob hi","where":"t.macro:2"}
                """), data(frames.get(1)));
        assertEquals(JsonParser.parseString("""
                {"runId":"mr_1","seq":1,"phase":"end","status":"ok"}
                """), data(frames.get(2)));
        assertEquals(JsonParser.parseString("""
                {"runId":"mr_1","seq":2,"phase":"end","status":"observed","check":{"who":"Bob","text":"hi","negate":false,
                 "windowMs":5000,"closedBy":"match","hint":"pass","told":[{"seq":1,"text":"§7Alice whispers: hi"}]}}
                """), data(frames.get(4)));
        assertEquals("event.macroEnd", frames.get(5).get("method").getAsString());
        assertEquals("done", data(frames.get(5)).get("status").getAsString());
    }

    @Test
    void everyFrameIsTheCanonicalEnvelopeWithTheStartingSession() throws Exception {
        List<JsonObject> frames = new ArrayList<>();
        EventBus bus = new EventBus(frame -> frames.add(JsonParser.parseString(frame).getAsJsonObject()));
        run(new MacroEvents("mr_1", "s_1", "Alice", "Bob", MacroEvents.STARTED_BY_MCTP, () -> bus), frames, new ToldLog());
        for (JsonObject f : frames) {
            JsonObject params = f.getAsJsonObject("params");
            assertEquals("2.0", f.get("jsonrpc").getAsString());
            assertFalse(f.has("id"), "a notification has no id");
            assertEquals("s_1", params.get("sessionId").getAsString());
            assertTrue(params.get("tsMs").getAsLong() > 0);
            assertTrue(params.has("data"));
        }
    }

    @Test
    void aRunStartedByACommandHasNoSession() throws Exception {
        List<JsonObject> frames = new ArrayList<>();
        EventBus bus = new EventBus(frame -> frames.add(JsonParser.parseString(frame).getAsJsonObject()));
        run(new MacroEvents("mr_2", null, "Alice", "Bob", MacroEvents.STARTED_BY_COMMAND, () -> bus), frames, new ToldLog());
        assertFalse(frames.get(0).getAsJsonObject("params").has("sessionId"));
        assertEquals("command", data(frames.get(0)).get("startedBy").getAsString());
    }

    @Test
    void nothingIsSentWhileTheBusIsntUp() throws Exception {
        MacroLibrary lib = MacroLibrary.of(Map.of("t.macro", "macro m\n/x\nend"));
        Macro m = lib.get("m");
        Map<String, String> builtIns = new HashMap<>(Map.of("me", "Alice"));
        MacroRun run = new MacroRun(lib, m, Args.bind(m, List.of(), builtIns), builtIns, new QuietHost(), new ToldLog())
                .observe(new MacroEvents("mr_3", null, "Alice", "", MacroEvents.STARTED_BY_COMMAND, () -> null));
        run.tick(0);
        run.tick(1); // must not throw
    }

    private static JsonObject data(JsonObject frame) {
        return frame.getAsJsonObject("params").getAsJsonObject("data");
    }
}
