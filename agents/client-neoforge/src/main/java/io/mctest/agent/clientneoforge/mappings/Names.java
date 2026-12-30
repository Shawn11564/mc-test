package io.mctest.agent.clientneoforge.mappings;

import io.mctest.agent.core.ElementModel;
import io.mctest.agent.core.ElementModel.ScreenSnapshot;
import io.mctest.agent.core.client.ClientBridge;
import io.mctest.agent.core.client.TestIdHolder;
import java.io.ByteArrayOutputStream;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import net.minecraft.SharedConstants;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.client.gui.components.events.GuiEventListener;
import net.minecraft.client.gui.screens.ConnectScreen;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.multiplayer.ServerData;
import net.minecraft.client.multiplayer.resolver.ServerAddress;
import net.minecraft.client.Screenshot;
import net.minecraft.network.chat.Component;
import net.neoforged.fml.ModList;
import net.neoforged.fml.loading.FMLLoader;
import net.neoforged.neoforge.client.event.ClientChatReceivedEvent;
import net.neoforged.neoforge.common.NeoForge;
import org.lwjgl.glfw.GLFW;
import com.google.gson.JsonObject;
import com.google.gson.JsonArray;
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.component.DataComponents;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraft.client.KeyMapping;
import java.util.Map;

/**
 * The NeoForge (Mojmap / official Mojang mappings) {@link ClientBridge}: the ONLY file in this module
 * that touches {@code net.minecraft.*} / Mojmap / GLFW symbols. Everything loader-neutral (selector
 * resolution, retries, assertions, result shapes) lives in {@code io.mctest.agent.core} and is exercised
 * there without Minecraft. M5 fan-out re-implements only this file per (loader × MC version) — Prime
 * Directive 2; a CI import-scan fails if a {@code net.minecraft.*} import leaks outside {@code mappings/}.
 *
 * <p>This is the Mojmap mirror of {@code /agents/client-fabric}'s Yarn-mapped {@code Names.java}: the
 * logic is identical (el-&lt;index&gt; ids, {@code roleOf}, {@code TestIdHolder} testId, render-thread
 * bounce via {@code Minecraft.getInstance().execute}, ring-buffered chat, framebuffer check); only the
 * obfuscation-mapped spellings differ (e.g. {@code Minecraft} not {@code MinecraftClient};
 * {@code AbstractWidget}/{@code Button}/{@code EditBox} not
 * {@code ClickableWidget}/{@code ButtonWidget}/{@code TextFieldWidget}; {@code Component.getString()}
 * not {@code Text.getString()}; {@code ConnectScreen.startConnecting} not {@code ConnectScreen.connect}).
 *
 * <p>It walks {@code Minecraft.getInstance().screen} into a loader-neutral {@link ScreenSnapshot}
 * (kind {@code "clientScreen"} or {@code "none"}), reads a stable {@code testId} via
 * {@code widget instanceof TestIdHolder}, maps widget classes to selector {@code role}s (DRIVERS.md §2.2),
 * and bounces every UI mutation onto the render thread via {@code Minecraft#execute}.
 */
public final class Names implements ClientBridge {

    /**
     * Backspaces sent to empty a screen-owned editor for {@code clear:true}. A sign line holds at
     * most 15 characters, so this covers the whole line with margin; extra backspaces on an empty
     * field are harmless no-ops.
     */
    private static final int CLEAR_BACKSPACES = 24;


    private final Minecraft client = Minecraft.getInstance();

    /** Recent client chat lines (plain text), oldest→newest, captured for {@code world.waitForChat}. */
    private final Deque<String> chatLog = new ArrayDeque<>();
    private final Deque<JsonObject> sequencedChat = new ArrayDeque<>();
    private long chatSequence;
    private static final int CHAT_LOG_LIMIT = 256;

    public Names() {
        // Tap the client's RECEIVED chat/game messages so recentChat() (→ world.waitForChat) has data.
        // NeoForge fires ClientChatReceivedEvent for messages the client receives over the network — the
        // realistic path a SUT confirmation ("Region loaded: TestRegion") takes when the server sends it
        // (as the Bukkit regions plugin does). NOTE: a line a mod inserts directly into the local Chat
        // component (ChatComponent.addMessage) does NOT route through this event; capturing those would
        // need a ChatComponent accessor (a second per-version mapped class, which Prime Directive 2 keeps
        // out of this one-file shim). The example client mod's direct HUD insert is a client-only
        // simplification — see examples/regions/mod.
        NeoForge.EVENT_BUS.addListener((ClientChatReceivedEvent event) ->
                recordChat(event.getMessage().getString()));
    }

    // --- version strings (loader-specific; supplied to ClientAgent.buildDispatch by the entrypoint) ---

    /** @return the running Minecraft version (e.g. {@code "1.21.1"}). */
    public String mcVersion() {
        return SharedConstants.getCurrentVersion().getName();
    }

    /** @return the NeoForge loader version (e.g. {@code "21.1.66"}). */
    public String loaderVersion() {
        return ModList.get().getModContainerById("neoforge")
                .map(c -> c.getModInfo().getVersion().toString())
                .orElseGet(() -> FMLLoader.versionInfo().neoForgeVersion());
    }

    // --- ClientBridge: screen introspection ---

    @Override
    public ScreenSnapshot snapshot() {
        return callOnClient(this::snapshotOnClient);
    }

    private ScreenSnapshot snapshotOnClient() {
        Screen screen = client.screen;
        ScreenSnapshot snap = new ScreenSnapshot();
        if (screen == null) {
            snap.kind = "none";
            return snap;
        }
        snap.kind = "clientScreen";
        if (screen instanceof AbstractContainerScreen<?> container) {
            snap.kind = "containerGui";
            for (var slot : container.getMenu().slots) {
                if (client.player != null && slot.container == client.player.getInventory()) continue;
                var stack = slot.getItem();
                if (stack.isEmpty() || !slot.isActive()) continue;
                var element = new ElementModel.Element("slot-" + slot.index, "slot", stack.getHoverName().getString());
                element.slot = slot.index;
                element.itemType = BuiltInRegistries.ITEM.getKey(stack.getItem()).toString();
                var lore = stack.get(DataComponents.LORE);
                if (lore != null) for (var line : lore.lines()) element.lore.add(line.getString());
                snap.elements.add(element);
            }
        }
        snap.screenId = screen.getClass().getName();
        Component title = screen.getTitle();
        if (title != null) {
            snap.title = title.getString();
            snap.titleRaw = title.getString();
        }
        int index = 0;
        for (GuiEventListener child : screen.children()) {
            collectElement(child, snap.elements, index);
            index++;
        }
        return snap;
    }

    /** Maps one client widget into the loader-neutral {@link ElementModel.Element} shape. */
    private void collectElement(GuiEventListener child, List<ElementModel.Element> out, int index) {
        if (child instanceof AbstractWidget widget) {
            ElementModel.Element el = new ElementModel.Element();
            el.elementId = "el-" + index;
            el.role = roleOf(widget);
            Component message = widget.getMessage();
            if (message != null) {
                el.label = message.getString();
                el.rawLabel = message.getString();
            }
            el.enabled = widget.active;
            el.visible = widget.visible;
            el.testId = readTestId(widget);
            out.add(el);
        }
    }

    /** Reads a stable {@code testId} from cooperating SUT widgets (DRIVERS.md §2.2 / PROTOCOL.md §7.3.2). */
    private static String readTestId(Object widget) {
        return widget instanceof TestIdHolder ? ((TestIdHolder) widget).mcTestId() : null;
    }

    /** Widget class → selector {@code role} (PROTOCOL.md role enum; DRIVERS.md §2.2). */
    private static String roleOf(AbstractWidget widget) {
        if (widget instanceof EditBox) {
            return "input";
        }
        if (widget instanceof Button) {
            return "button";
        }
        return "listItem";
    }

    // --- ClientBridge: actions (all UI mutation scheduled on the render thread) ---

    @Override
    public boolean clickElement(String elementId, String button, String clickType) {
        if (elementId.startsWith("slot-")) {
            return callOnClient(() -> {
                Screen before = client.screen;
                if (!(before instanceof AbstractContainerScreen<?> container) || client.player == null || client.gameMode == null) {
                    throw new IllegalStateException("Container is no longer open");
                }
                int index = Integer.parseInt(elementId.substring(5));
                var slot = container.getMenu().getSlot(index);
                if (!slot.isActive() || slot.container == client.player.getInventory()) throw new IllegalStateException("Slot unavailable");
                client.gameMode.handleInventoryMouseClick(container.getMenu().containerId, index,
                        glfwMouseButton(button), "shift".equalsIgnoreCase(clickType) ? ClickType.QUICK_MOVE : ClickType.PICKUP, client.player);
                return client.screen != before;
            });
        }
        Screen before = client.screen;
        AbstractWidget widget = findWidget(before, elementId);
        if (widget == null) {
            return false;
        }
        // Click at the widget centre on the render thread; onPress/onClick fires the SUT handler.
        double cx = widget.getX() + widget.getWidth() / 2.0;
        double cy = widget.getY() + widget.getHeight() / 2.0;
        int mouseButton = glfwMouseButton(button);
        // Click AND read the resulting screen ON the render thread, then block for the result —
        // client.execute() only enqueues, so reading screen off-thread would race the click and report
        // screenChanged=false even when the screen changed (suppressing event.screenChanged).
        return callOnClient(() -> {
            widget.mouseClicked(cx, cy, mouseButton);
            return client.screen != before;
        });
    }

    @Override
    public boolean typeText(String elementId, String text, boolean clear, boolean submit) {
        Screen screen = client.screen;
        AbstractWidget target = elementId != null ? findWidget(screen, elementId) : focusedField(screen);
        if (target instanceof EditBox field) {
            runOnClient(() -> {
                field.setFocused(true);
                if (clear) {
                    field.setValue("");
                }
                // Replay per-char so SUT change-listeners fire (DRIVERS.md §2.2).
                for (int i = 0; i < text.length(); i++) {
                    field.charTyped(text.charAt(i), 0);
                }
                if (submit) {
                    field.keyPressed(GLFW.GLFW_KEY_ENTER, 0, 0);
                }
            });
            return true;
        }
        return false;
    }

    /**
     * Screen-level fallback for {@code screen.typeText}: replays characters on the open Screen for
     * screens that own their own text editing and expose NO {@code EditBox} — the vanilla
     * SIGN EDITOR (it drives a {@code SelectionManager} straight from {@code Screen#charTyped}).
     *
     * <p>Honesty is carried by {@code charTyped}'s own boolean: we report {@code true} only when the
     * screen actually CONSUMED the characters, so a screen that ignores text still becomes
     * {@code ELEMENT_NOT_FOUND} in core rather than a silent {@code ok:true}. Core decides when to
     * call this (no-selector only) — this method is pure mapping tax.
     */
    @Override
    public boolean typeIntoScreen(String text, boolean clear, boolean submit) {
        return callOnClient(() -> {
            Screen screen = client.screen;
            if (screen == null) {
                return false;
            }
            boolean clearedAny = false;
            if (clear) {
                // No setText to call: a screen-owned editor is emptied the way a player would,
                // with backspaces. Bounded by the longest line a sign can hold.
                for (int i = 0; i < CLEAR_BACKSPACES; i++) {
                    clearedAny |= screen.keyPressed(GLFW.GLFW_KEY_BACKSPACE, 0, 0);
                }
            }
            boolean typedAny = false;
            for (int i = 0; i < text.length(); i++) {
                typedAny |= screen.charTyped(text.charAt(i), 0);
            }
            if (submit) {
                // On a sign editor ENTER advances a line / finishes the edit.
                screen.keyPressed(GLFW.GLFW_KEY_ENTER, 0, 0);
            }
            // An empty text with clear:true is satisfied by the clear alone; an empty text with no
            // clear typed nothing, and claiming success there would be the false green again.
            return text.isEmpty() ? (clear && clearedAny) : typedAny;
        });
    }

    @Override
    public boolean pressKey(String keyName, int glfwKeyCode, List<String> modifiers) {
        Screen before = client.screen;
        int mods = glfwModifiers(modifiers);
        // Dispatch the key AND sample screen on the render thread (see clickElement).
        return callOnClient(() -> {
            if (client.screen != null) {
                client.screen.keyPressed(glfwKeyCode, 0, mods);
            }
            return client.screen != before;
        });
    }

    @Override
    public boolean closeScreen() {
        // Close AND confirm on the render thread that a screen was actually open and is now gone.
        return callOnClient(() -> {
            if (client.screen == null) {
                return false;
            }
            client.screen.onClose();
            return client.screen == null;
        });
    }

    // --- ClientBridge: framebuffer ---

    @Override
    public byte[] screenshotPng() {
        if (!hasFramebuffer()) {
            return null;
        }
        try {
            // Screenshot.takeScreenshot copies the framebuffer into a NativeImage; encode PNG.
            return callOnClient(() -> {
                try {
                    var image = Screenshot.takeScreenshot(client.getMainRenderTarget());
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    // NativeImage.writeToChannel(...) is private in Mojmap 1.21.x; asByteArray() is the
                    // public PNG-encode (same call the Forge shim uses).
                    out.write(image.asByteArray());
                    image.close();
                    return out.toByteArray();
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
            });
        } catch (RuntimeException e) {
            return null;
        }
    }

    @Override
    public boolean hasFramebuffer() {
        // A real rendered client has a window + framebuffer; a dedicated/headless JVM does not.
        return client.getWindow() != null && client.getMainRenderTarget() != null;
    }

    // --- ClientBridge: world / chat ---

    @Override
    public void joinServer(String host, int port, String username) throws io.mctest.agent.core.McTestException {
        if (username != null && !username.equals(client.getUser().getName())) {
            throw io.mctest.agent.core.McTestException.invalidParams("Launch identity differs from requested player: " + username);
        }
        // Wait for the client's INITIAL resource reload (which compiles the core shaders) to FINISH and
        // the title screen to come up before connecting. Connecting mid-reload makes the world start
        // rendering while `ShaderInstance`s are still null → a render-thread NPE in LevelRenderer (the
        // crash report's "Last reload … Finished: No"). The LoadingOverlay is present for the duration of
        // that reload; once it's gone AND a screen is set, the client is idle at the title screen and safe
        // to connect. Polled off the render thread (we're on the MCTP handler thread), bounded so a stuck
        // load still returns and the join fails honestly rather than hanging.
        long readyDeadline = System.currentTimeMillis() + 120000L;
        while ((client.getOverlay() != null || client.screen == null)
                && System.currentTimeMillis() < readyDeadline) {
            try {
                Thread.sleep(50);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        ServerData data = new ServerData(username, host + ":" + port, ServerData.Type.OTHER);
        ServerAddress address = new ServerAddress(host, port);
        runOnClient(() -> ConnectScreen.startConnecting(
                new TitleScreen(), client, address, data, false, null));
        // world.join must mean "joined AND ready". ConnectScreen.startConnecting only INITIATES the
        // connection; client.player stays null for several render ticks afterwards. Without this wait,
        // a command/chat issued immediately after join (e.g. /or) runs while client.player is null and
        // is SILENTLY DROPPED by runCommand/sendChat. Poll OFF the render thread (this runs on the MCTP
        // handler thread) so the render thread stays free to spawn the player; bounded so a failed
        // connect still returns.
        long deadline = System.currentTimeMillis() + 30000L;
        while (!callOnClient(() -> client.player != null && client.level != null && client.screen == null && client.getOverlay() == null)
                && System.currentTimeMillis() < deadline) {
            try {
                Thread.sleep(50);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        if (!callOnClient(() -> client.player != null && client.level != null && client.screen == null && client.getOverlay() == null)) {
            throw io.mctest.agent.core.McTestException.worldNotReady("Client did not finish joining and loading the world");
        }
    }

    @Override
    public void leaveServer() {
        // Tear down the client's connection to the integrated/dedicated server (returns to the menu).
        runOnClient(() -> {
            if (client.level != null) {
                client.level.disconnect();
            }
            client.disconnect();
        });
    }

    @Override
    public void runCommand(String command) {
        // command has no leading '/'; sendCommand sends a slash command to the server.
        runOnClient(() -> {
            if (client.player != null && client.player.connection != null) {
                client.player.connection.sendCommand(command);
            }
        });
    }

    @Override
    public void sendChat(String message) {
        runOnClient(() -> {
            if (client.player != null && client.player.connection != null) {
                client.player.connection.sendChat(message);
            }
        });
    }

    @Override
    public List<String> recentChat() {
        synchronized (chatLog) {
            return new ArrayList<>(chatLog);
        }
    }

    @Override
    public boolean supportsPlayerDiscovery() { return true; }

    @Override
    public boolean supportsWorldInteraction() { return true; }

    private Map<String, KeyMapping> controls() {
        var o = client.options;
        return Map.of("forward", o.keyUp, "back", o.keyDown, "left", o.keyLeft, "right", o.keyRight,
                "jump", o.keyJump, "sneak", o.keyShift, "sprint", o.keySprint);
    }

    @Override
    public JsonObject worldAction(String method, JsonObject params) throws io.mctest.agent.core.McTestException {
        if (client.player == null || client.gameMode == null || client.level == null) throw io.mctest.agent.core.McTestException.worldNotReady("Player not connected");
        if (method.equals("world.move")) {
            JsonObject states = params.has("controls") ? params.getAsJsonObject("controls") : new JsonObject();
            for (String name : states.keySet()) if (!controls().containsKey(name)) throw io.mctest.agent.core.McTestException.invalidParams("Unknown movement control: " + name);
            runOnClient(() -> {
                if (params.has("stop") && params.get("stop").getAsBoolean()) controls().values().forEach(k -> k.setDown(false));
                else for (var entry : states.entrySet()) controls().get(entry.getKey()).setDown(entry.getValue().getAsBoolean());
            });
            if (params.has("durationMs")) {
                long duration = params.get("durationMs").getAsLong();
                try { Thread.sleep(Math.min(30000, Math.max(0, duration))); }
                catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                finally { runOnClient(() -> states.keySet().forEach(name -> controls().get(name).setDown(false))); }
            }
            return callOnClient(() -> {
                JsonObject result = new JsonObject(); result.addProperty("ok", true);
                result.add("position", playerView().get("position"));
                JsonArray held = new JsonArray(); controls().forEach((name, key) -> { if (key.isDown()) held.add(name); });
                result.add("held", held); return result;
            });
        }
        if (method.equals("world.setHeldItem")) {
            boolean found = callOnClient(() -> {
                var inventory = client.player.getInventory();
                int slot = params.has("slot") ? params.get("slot").getAsInt() : -1;
                if (params.has("item")) {
                    for (int i = 0; i < 36; i++) if (BuiltInRegistries.ITEM.getKey(inventory.getItem(i).getItem()).toString().equals(params.get("item").getAsString()) && !inventory.getItem(i).isEmpty()) { slot = i; break; }
                }
                if (slot < 0 || slot > 35) return false;
                boolean off = params.has("hand") && params.get("hand").getAsString().equals("off");
                if (off) client.gameMode.handleInventoryMouseClick(client.player.inventoryMenu.containerId, slot < 9 ? slot + 36 : slot, 40, ClickType.SWAP, client.player);
                else if (slot >= 9) client.gameMode.handleInventoryMouseClick(client.player.inventoryMenu.containerId, slot, inventory.selected, ClickType.SWAP, client.player);
                else inventory.selected = slot;
                // This sends the normal carried-slot packet, including before a following command.
                client.getConnection().send(new net.minecraft.network.protocol.game.ServerboundSetCarriedItemPacket(inventory.selected));
                return true;
            });
            if (!found) throw io.mctest.agent.core.McTestException.elementNotFound(params);
            return callOnClient(() -> {
                JsonObject result = new JsonObject(); result.addProperty("ok", true);
                JsonObject held = new JsonObject(); var stack = params.has("hand") && params.get("hand").getAsString().equals("off") ? client.player.getOffhandItem() : client.player.getMainHandItem();
                held.addProperty("type", BuiltInRegistries.ITEM.getKey(stack.getItem()).toString()); held.addProperty("count", stack.getCount());
                result.add("held", held); return result;
            });
        }
        if (method.equals("world.look")) return callOnClient(() -> {
            if (params.has("at")) {
                var point = params.getAsJsonObject("at");
                double dx = point.get("x").getAsDouble() - client.player.getX(), dz = point.get("z").getAsDouble() - client.player.getZ();
                double dy = point.get("y").getAsDouble() - client.player.getEyeY();
                client.player.setYRot((float) (Math.toDegrees(Math.atan2(dz, dx)) - 90));
                client.player.setXRot((float) -Math.toDegrees(Math.atan2(dy, Math.hypot(dx, dz))));
            } else {
                if (params.has("yaw")) client.player.setYRot(params.get("yaw").getAsFloat());
                if (params.has("pitch")) client.player.setXRot(Math.max(-90, Math.min(90, params.get("pitch").getAsFloat())));
            }
            JsonObject result = new JsonObject(); result.addProperty("ok", true);
            result.addProperty("yaw", client.player.getYRot()); result.addProperty("pitch", client.player.getXRot()); return result;
        });
        var p = params.getAsJsonObject("pos");
        BlockPos pos = new BlockPos(p.get("x").getAsInt(), p.get("y").getAsInt(), p.get("z").getAsInt());
        Direction face = Direction.valueOf(params.has("face") ? params.get("face").getAsString().toUpperCase(java.util.Locale.ROOT) : "UP");
        if (callOnClient(() -> client.player.getEyePosition().distanceToSqr(Vec3.atCenterOf(pos))) > 36) throw io.mctest.agent.core.McTestException.invalidParams("Block outside player reach");
        if (method.equals("world.useBlock")) return callOnClient(() -> {
            InteractionHand hand = params.has("hand") && params.get("hand").getAsString().equals("off") ? InteractionHand.OFF_HAND : InteractionHand.MAIN_HAND;
            boolean previous = client.player.isShiftKeyDown();
            try {
                boolean sneak = params.has("sneak") && params.get("sneak").getAsBoolean();
                client.player.setShiftKeyDown(sneak);
                client.getConnection().send(new net.minecraft.network.protocol.game.ServerboundPlayerCommandPacket(client.player, sneak ? net.minecraft.network.protocol.game.ServerboundPlayerCommandPacket.Action.PRESS_SHIFT_KEY : net.minecraft.network.protocol.game.ServerboundPlayerCommandPacket.Action.RELEASE_SHIFT_KEY));
                var hit = Vec3.atCenterOf(pos).add(Vec3.atLowerCornerOf(face.getNormal()).scale(0.5));
                if (params.has("cursor")) {
                    var cursor = params.getAsJsonObject("cursor");
                    hit = new Vec3(pos.getX() + cursor.get("x").getAsDouble(), pos.getY() + cursor.get("y").getAsDouble(), pos.getZ() + cursor.get("z").getAsDouble());
                }
                var outcome = client.gameMode.useItemOn(client.player, hand, new BlockHitResult(hit, face, pos, false));
                if (!outcome.consumesAction()) client.gameMode.useItem(client.player, hand);
                client.player.swing(hand);
            } finally {
                client.player.setShiftKeyDown(previous);
                client.getConnection().send(new net.minecraft.network.protocol.game.ServerboundPlayerCommandPacket(client.player, previous ? net.minecraft.network.protocol.game.ServerboundPlayerCommandPacket.Action.PRESS_SHIFT_KEY : net.minecraft.network.protocol.game.ServerboundPlayerCommandPacket.Action.RELEASE_SHIFT_KEY));
            }
            JsonObject result = new JsonObject(); result.addProperty("ok", true); return result;
        });
        if (method.equals("world.attackBlock")) {
            runOnClient(() -> client.gameMode.startDestroyBlock(pos, face));
            if (params.has("breakBlock") && params.get("breakBlock").getAsBoolean()) {
                long deadline = System.currentTimeMillis() + 10000;
                while (System.currentTimeMillis() < deadline && !callOnClient(() -> client.level.getBlockState(pos).isAir())) {
                    runOnClient(() -> client.gameMode.continueDestroyBlock(pos, face));
                    try { Thread.sleep(50); } catch (InterruptedException e) { Thread.currentThread().interrupt(); break; }
                }
            }
            return callOnClient(() -> {
                client.gameMode.stopDestroyBlock(); JsonObject result = new JsonObject(); result.addProperty("ok", true);
                result.addProperty("broken", client.level.getBlockState(pos).isAir()); return result;
            });
        }
        throw io.mctest.agent.core.McTestException.invalidParams("Unknown world action: " + method);
    }

    @Override
    public JsonObject playerView() {
        return callOnClient(() -> {
            if (client.player == null) throw new IllegalStateException("Player not connected");
            JsonObject result = new JsonObject();
            result.addProperty("ok", true);
            JsonObject position = new JsonObject();
            position.addProperty("x", client.player.getX());
            position.addProperty("y", client.player.getY());
            position.addProperty("z", client.player.getZ());
            result.add("position", position);
            JsonArray inventory = new JsonArray();
            var items = client.player.getInventory();
            for (int i = 0; i < items.getContainerSize(); i++) {
                var stack = items.getItem(i);
                if (stack.isEmpty()) continue;
                JsonObject item = new JsonObject();
                item.addProperty("type", BuiltInRegistries.ITEM.getKey(stack.getItem()).toString());
                item.addProperty("count", stack.getCount());
                inventory.add(item);
            }
            result.add("inventory", inventory);
            JsonArray chat = new JsonArray();
            synchronized (chatLog) { for (var line : sequencedChat) chat.add(line.deepCopy()); }
            result.add("chat", chat);
            return result;
        });
    }

    @Override
    public CompletableFuture<List<String>> suggestCommands(String prefix) {
        // Initiate on the render thread; await server completion on the RPC thread in core.
        return callOnClient(() -> {
            var connection = client.getConnection();
            if (connection == null || client.player == null) throw new IllegalStateException("Player not connected");
            var dispatcher = connection.getCommands();
            return dispatcher.getCompletionSuggestions(dispatcher.parse(prefix, connection.getSuggestionsProvider()))
                    .thenApply(suggestions -> suggestions.getList().stream().map(s -> s.apply(prefix)).toList());
        });
    }

    /**
     * Records a plain client chat line (oldest→newest, ring-buffered) from the constructor's
     * {@code ClientChatReceivedEvent} tap, so {@code world.waitForChat} can poll {@link #recentChat()}.
     */
    private void recordChat(String plain) {
        if (plain == null) {
            return;
        }
        synchronized (chatLog) {
            chatLog.addLast(plain);
            JsonObject line = new JsonObject();
            line.addProperty("seq", ++chatSequence);
            line.addProperty("text", plain);
            sequencedChat.addLast(line);
            while (sequencedChat.size() > CHAT_LOG_LIMIT) sequencedChat.removeFirst();
            while (chatLog.size() > CHAT_LOG_LIMIT) {
                chatLog.removeFirst();
            }
        }
    }

    // --- helpers (Mojmap-mapped; confined to this file) ---

    /**
     * Runs {@code body} on the client/render thread and BLOCKS until it finishes. {@code client.execute}
     * only enqueues (it returns immediately off-thread), so any caller that reads post-action client
     * state must go through here — otherwise the read races the still-queued action.
     */
    private void runOnClient(Runnable body) {
        callOnClient(() -> {
            body.run();
            return null;
        });
    }

    /**
     * Schedules {@code body} on the render thread and blocks for its result. Used wherever a bridge
     * primitive must observe the action's effect (e.g. {@code screen} after a click). The MCTP handler
     * thread is never the render thread, so the {@code execute}+{@code join} cannot self-deadlock; the
     * {@code isSameThread()} guard keeps it correct even if a future caller is already on-thread.
     */
    private <T> T callOnClient(java.util.function.Supplier<T> body) {
        if (client.isSameThread()) {
            return body.get();
        }
        CompletableFuture<T> future = new CompletableFuture<>();
        client.execute(() -> {
            try {
                future.complete(body.get());
            } catch (RuntimeException e) {
                future.completeExceptionally(e);
            }
        });
        return future.join();
    }

    /** Resolves the widget core addressed by {@code el-<n>} against the screen's child list order. */
    private AbstractWidget findWidget(Screen screen, String elementId) {
        if (screen == null || elementId == null || !elementId.startsWith("el-")) {
            return null;
        }
        int wanted;
        try {
            wanted = Integer.parseInt(elementId.substring("el-".length()));
        } catch (NumberFormatException e) {
            return null;
        }
        int index = 0;
        for (GuiEventListener child : screen.children()) {
            if (index == wanted && child instanceof AbstractWidget widget) {
                return widget;
            }
            index++;
        }
        return null;
    }

    /** Best-effort focused text field on the current screen (for {@code typeText} with no selector). */
    private AbstractWidget focusedField(Screen screen) {
        if (screen != null) {
            GuiEventListener focused = screen.getFocused();
            if (focused instanceof EditBox field) {
                return field;
            }
        }
        return null;
    }

    /** Maps the MCTP {@code button} token to a GLFW mouse button (left default). */
    private static int glfwMouseButton(String button) {
        if (button != null && button.equalsIgnoreCase("right")) {
            return GLFW.GLFW_MOUSE_BUTTON_RIGHT;
        }
        if (button != null && button.equalsIgnoreCase("middle")) {
            return GLFW.GLFW_MOUSE_BUTTON_MIDDLE;
        }
        return GLFW.GLFW_MOUSE_BUTTON_LEFT;
    }

    /** ORs the semantic modifier names into the GLFW modifier bitmask. */
    private static int glfwModifiers(List<String> modifiers) {
        int mods = 0;
        if (modifiers != null) {
            for (String m : modifiers) {
                if (m == null) {
                    continue;
                }
                switch (m.toLowerCase(java.util.Locale.ROOT)) {
                    case "shift" -> mods |= GLFW.GLFW_MOD_SHIFT;
                    case "ctrl", "control" -> mods |= GLFW.GLFW_MOD_CONTROL;
                    case "alt" -> mods |= GLFW.GLFW_MOD_ALT;
                    case "super", "meta" -> mods |= GLFW.GLFW_MOD_SUPER;
                    default -> {
                        // Unknown modifier — ignore (core already resolved the primary key code).
                    }
                }
            }
        }
        return mods;
    }
}
