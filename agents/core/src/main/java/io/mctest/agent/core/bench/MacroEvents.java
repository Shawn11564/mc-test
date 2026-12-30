package io.mctest.agent.core.bench;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import io.mctest.agent.core.EventBus;
import java.util.function.Supplier;

/**
 * Sends one macro run's structured progress to every MCTP client (PROTOCOL.md §7.5, cap {@code benchMacros}): the run's
 * start as {@code event.macroStart}, each step as {@code event.macroStep} twice ({@code phase:"start"}, then
 * {@code phase:"end"} with its status and, for a {@code waitfor}/{@code expect}, its {@code check}: the evidence the
 * runner judges), and the run's end as {@code event.macroEnd}. Each goes in the §3.6 envelope
 * {@code {sessionId?, tsMs, data}}: {@code sessionId} names the session whose {@code bench.runMacro} started the run and
 * is absent for a run started by a command, since every client receives every run (a watcher sees a {@code /m} typed in
 * game). Game-free, so every loader's shim sends the same shapes.
 */
public final class MacroEvents implements MacroRun.Observer {

    /** What started a run: {@code bench.runMacro}, or a {@code /macro} or {@code /m} command. */
    public static final String STARTED_BY_MCTP = "mctp";
    public static final String STARTED_BY_COMMAND = "command";

    private final String runId;
    private final String sessionId;
    private final String who;
    private final String args;
    private final String startedBy;
    private final Supplier<EventBus> bus;

    /**
     * @param sessionId the session that started the run, or null for a run started by a command.
     * @param who who runs it: the actor or player name, or the console's name.
     * @param args the values as given after the macro's name ({@code ""} when none).
     * @param startedBy {@link #STARTED_BY_MCTP} or {@link #STARTED_BY_COMMAND}.
     * @param bus the MCTP server's event bus, or null while it isn't up (events are then dropped).
     */
    public MacroEvents(String runId, String sessionId, String who, String args, String startedBy, Supplier<EventBus> bus) {
        this.runId = runId;
        this.sessionId = sessionId;
        this.who = who;
        this.args = args == null ? "" : args;
        this.startedBy = startedBy;
        this.bus = bus;
    }

    public String runId() {
        return runId;
    }

    @Override
    public void started(String macro, String title, String where) {
        JsonObject d = new JsonObject();
        d.addProperty("runId", runId);
        d.addProperty("macro", macro);
        d.addProperty("args", args);
        d.addProperty("title", title);
        d.addProperty("who", who);
        d.addProperty("startedBy", startedBy);
        d.addProperty("where", where);
        emit("event.macroStart", d);
    }

    @Override
    public void stepStarted(int seq, int depth, String kind, String text, String where) {
        JsonObject d = step(seq, "start");
        d.addProperty("depth", depth);
        d.addProperty("kind", kind);
        d.addProperty("text", text);
        d.addProperty("where", where);
        emit("event.macroStep", d);
    }

    @Override
    public void stepEnded(int seq, String status, String detail, MacroRun.Check check) {
        JsonObject d = step(seq, "end");
        d.addProperty("status", status);
        if (detail != null) {
            d.addProperty("detail", detail);
        }
        if (check != null) {
            d.add("check", check(check));
        }
        emit("event.macroStep", d);
    }

    @Override
    public void ended(String status, String text) {
        JsonObject d = new JsonObject();
        d.addProperty("runId", runId);
        d.addProperty("status", status);
        d.addProperty("text", text);
        emit("event.macroEnd", d);
    }

    /** The evidence window as it goes on the wire: what the runner judges. */
    static JsonObject check(MacroRun.Check check) {
        JsonObject c = new JsonObject();
        c.addProperty("who", check.who());
        c.addProperty("text", check.text());
        c.addProperty("negate", check.negate());
        c.addProperty("windowMs", check.ticks() * 50L);
        c.addProperty("closedBy", check.closedBy());
        c.addProperty("hint", check.hint());
        JsonArray told = new JsonArray();
        for (ToldLog.Entry e : check.told()) {
            JsonObject t = new JsonObject();
            t.addProperty("seq", e.seq());
            t.addProperty("text", e.text());
            told.add(t);
        }
        c.add("told", told);
        return c;
    }

    private JsonObject step(int seq, String phase) {
        JsonObject d = new JsonObject();
        d.addProperty("runId", runId);
        d.addProperty("seq", seq);
        d.addProperty("phase", phase);
        return d;
    }

    private void emit(String method, JsonObject data) {
        EventBus b = bus.get();
        if (b == null) {
            return;
        }
        JsonObject params = new JsonObject();
        if (sessionId != null) {
            params.addProperty("sessionId", sessionId);
        }
        params.addProperty("tsMs", System.currentTimeMillis());
        params.add("data", data);
        b.emit(method, params);
    }
}
