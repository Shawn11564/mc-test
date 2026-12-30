package io.mctest.agent.core.bench;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * The told log against the shared matching table (packages/protocol/fixtures/conformance/told-matching.json), the one
 * the runner's judge is tested against too: when both pass it, an honest agent's {@code hint} and the runner's verdict
 * can't disagree (PROTOCOL.md §7.5).
 */
class ToldLogParityTest {

    @Test
    void theToldLogMatchesEveryCaseOfTheSharedTable() throws Exception {
        JsonObject table = JsonParser.parseString(
                Files.readString(table(), StandardCharsets.UTF_8)).getAsJsonObject();
        List<String> wrong = new ArrayList<>();
        int n = 0;
        for (JsonElement e : table.getAsJsonArray("cases")) {
            JsonObject c = e.getAsJsonObject();
            String message = c.get("message").getAsString();
            String text = c.get("text").getAsString();
            boolean want = c.get("matches").getAsBoolean();
            ToldLog told = new ToldLog();
            told.record("Bob", message);
            // The two paths a waitfor/expect takes on the agent (MacroRun.checkWait).
            boolean got = ToldLog.captures(text).isEmpty()
                    ? told.find("Bob", 0, text) != null
                    : told.match("Bob", 0, text) != null;
            if (got != want) {
                wrong.add("\"" + text + "\" vs \"" + message + "\": expected " + want + ", got " + got);
            }
            n++;
        }
        assertTrue(n >= 10, "the table has its cases");
        assertEquals(List.of(), wrong);
    }

    private static Path table() {
        Path base = Paths.get("").toAbsolutePath();
        for (int i = 0; i < 6 && base != null; i++) {
            Path candidate = base.resolve("packages/protocol/fixtures/conformance/told-matching.json");
            if (Files.isRegularFile(candidate)) {
                return candidate;
            }
            base = base.getParent();
        }
        return Paths.get("packages/protocol/fixtures/conformance/told-matching.json");
    }
}
