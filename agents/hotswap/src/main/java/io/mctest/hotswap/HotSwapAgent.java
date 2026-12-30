package io.mctest.hotswap;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.lang.instrument.ClassDefinition;
import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.ProtectionDomain;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.HashMap;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Redefines classes for {@code mc-test dev}. It decides nothing: the dev session compares the
 * builds, asks what is loaded, and says what to load. One request per loopback connection:
 *
 * <pre>
 *   token                       from the file this agent writes to the directory it was given
 *   read | redefine
 *   sibling &lt;class name&gt;        any class of the same jar; a loaded one shows the class loader
 *   class &lt;name&gt; &lt;base64&gt;       the bytes as they are in the jar
 *   end
 * </pre>
 *
 * The answer has one line per class, {@code class name loaded prepared}: what the JVM runs now, and
 * the given bytes after this server's own load-time rewriting. Then {@code ok}, or {@code error …}.
 * {@code redefine} replaces all the classes or none of them.
 */
public final class HotSwapAgent {

    private final Instrumentation jvm;
    private final byte[] token;

    private HotSwapAgent(Instrumentation jvm, String token) {
        this.jvm = jvm;
        this.token = token.getBytes(StandardCharsets.UTF_8);
    }

    /** {@code dir}: where to write how to reach this agent. The caller empties it before each start. */
    public static void premain(String dir, Instrumentation jvm) throws IOException {
        byte[] random = new byte[32];
        new SecureRandom().nextBytes(random);
        StringBuilder token = new StringBuilder();
        for (byte b : random) token.append(String.format("%02x", b));

        // Spelled out: Forge and NeoForge start their JVM with a preference that makes "loopback" ::1.
        ServerSocket socket = new ServerSocket(0, 4, InetAddress.getByAddress(new byte[] {127, 0, 0, 1}));
        HotSwapAgent agent = new HotSwapAgent(jvm, token.toString());
        Thread thread = new Thread(() -> agent.serve(socket), "mc-test-hotswap");
        thread.setDaemon(true);
        thread.start();

        // A temp file is readable by its owner only, and the move keeps that.
        Path folder = new File(dir).toPath();
        Path temp = Files.createTempFile(folder, "agent", ".tmp");
        Files.write(temp, (socket.getLocalPort() + " " + token + "\n").getBytes(StandardCharsets.UTF_8));
        Files.move(temp, folder.resolve("agent"), StandardCopyOption.REPLACE_EXISTING);
    }

    private void serve(ServerSocket socket) {
        while (true) {
            try (Socket caller = socket.accept()) {
                caller.setSoTimeout(30_000);
                answer(caller);
            } catch (Throwable e) {
                // One bad caller, or a class that wouldn't load, must not end the agent.
                System.err.println("[mc-test-hotswap] " + e);
            }
        }
    }

    private void answer(Socket caller) throws IOException {
        BufferedReader in = new BufferedReader(new InputStreamReader(caller.getInputStream(), StandardCharsets.UTF_8));
        PrintWriter out = new PrintWriter(new OutputStreamWriter(caller.getOutputStream(), StandardCharsets.UTF_8));
        String given = in.readLine();
        if (given == null || !MessageDigest.isEqual(given.getBytes(StandardCharsets.UTF_8), token)) {
            out.print("error not authorized\n");
            out.flush();
            return;
        }
        try {
            String command = in.readLine();
            if (!"read".equals(command) && !"redefine".equals(command)) throw new IOException("unknown command");
            List<String> siblings = new ArrayList<>();
            Map<String, byte[]> bytesOf = new LinkedHashMap<>();
            for (String line = in.readLine(); !"end".equals(line); line = in.readLine()) {
                if (line == null) throw new IOException("the request ended early");
                String[] parts = line.split(" ");
                if (parts[0].equals("sibling")) siblings.add(parts[1]);
                else if (parts[0].equals("class")) bytesOf.put(parts[1], Base64.getDecoder().decode(parts[2]));
                else throw new IOException("unknown line");
            }
            Map<String, Class<?>> classes = find(bytesOf.keySet(), siblings);
            Map<String, byte[]> prepared = new HashMap<>();
            for (Map.Entry<String, byte[]> e : bytesOf.entrySet()) {
                prepared.put(e.getKey(), prepare(classes.get(e.getKey()), e.getValue()));
            }
            if (command.equals("redefine")) {
                List<ClassDefinition> definitions = new ArrayList<>();
                for (Map.Entry<String, Class<?>> e : classes.entrySet()) {
                    definitions.add(new ClassDefinition(e.getValue(), prepared.get(e.getKey())));
                }
                jvm.redefineClasses(definitions.toArray(new ClassDefinition[0]));
            }
            Map<Class<?>, byte[]> loaded = loaded(classes.values());
            Base64.Encoder base64 = Base64.getEncoder();
            for (Map.Entry<String, Class<?>> e : classes.entrySet()) {
                byte[] now = loaded.get(e.getValue());
                if (now == null) throw new IllegalStateException("the JVM did not give back " + e.getKey());
                out.print("class " + e.getKey() + " " + base64.encodeToString(now) + " " + base64.encodeToString(prepared.get(e.getKey())) + "\n");
            }
            out.print("ok\n");
        } catch (Throwable e) {
            // Errors too: a refused redefinition is an UnsupportedOperationException or a LinkageError.
            out.print("error " + String.valueOf(e).replace('\n', ' ').replace('\r', ' ') + "\n");
        }
        out.flush();
    }

    /** The loaded class for each name. One not used yet is loaded now, from the jar the server opened, but not initialized. */
    private Map<String, Class<?>> find(Set<String> names, List<String> siblings) throws ClassNotFoundException {
        Map<String, List<Class<?>>> byName = new HashMap<>();
        for (String name : names) byName.put(name, new ArrayList<>());
        for (String name : siblings) byName.putIfAbsent(name, new ArrayList<>());
        for (Class<?> c : jvm.getAllLoadedClasses()) {
            List<Class<?>> same = byName.get(c.getName());
            if (same != null) same.add(c);
        }
        Set<ClassLoader> loaders = Collections.newSetFromMap(new IdentityHashMap<>());
        for (List<Class<?>> same : byName.values()) for (Class<?> c : same) loaders.add(c.getClassLoader());
        if (loaders.isEmpty()) throw new IllegalStateException("none of the jar's classes is loaded");
        if (loaders.size() > 1) throw new IllegalStateException(loaders.size() + " class loaders hold the jar's classes");
        ClassLoader loader = loaders.iterator().next();
        Map<String, Class<?>> found = new LinkedHashMap<>();
        for (String name : names) {
            List<Class<?>> same = byName.get(name);
            Class<?> c = same.isEmpty() ? Class.forName(name, false, loader) : same.get(0);
            if (c.getClassLoader() != loader) throw new IllegalStateException(name + " comes from another class loader");
            if (!jvm.isModifiableClass(c)) throw new IllegalStateException(name + " can't be modified");
            found.put(name, c);
        }
        return found;
    }

    /** What the JVM runs now: a transformer sees each class's current bytes, and leaves them as they are. */
    private Map<Class<?>, byte[]> loaded(Iterable<Class<?>> classes) throws Exception {
        Map<Class<?>, byte[]> bytes = new ConcurrentHashMap<>();
        List<Class<?>> wanted = new ArrayList<>();
        for (Class<?> c : classes) wanted.add(c);
        ClassFileTransformer reader = new ClassFileTransformer() {
            @Override
            public byte[] transform(ClassLoader loader, String name, Class<?> c, ProtectionDomain domain, byte[] now) {
                if (c != null && wanted.contains(c)) bytes.put(c, now.clone());
                return null;
            }
        };
        jvm.addTransformer(reader, true);
        try {
            jvm.retransformClasses(wanted.toArray(new Class<?>[0]));
        } finally {
            jvm.removeTransformer(reader);
        }
        return bytes;
    }

    /**
     * The given bytes as this class's own loader would have defined them. Bukkit servers rewrite each plugin
     * class for the API version it was written for; the caller checks the result against what is loaded, so a
     * server that does more than this is noticed there.
     */
    private static byte[] prepare(Class<?> c, byte[] bytes) throws Exception {
        ClassLoader loader = c.getClassLoader();
        if (loader == null) return bytes;
        String path = c.getName().replace('.', '/') + ".class";
        switch (loader.getClass().getName()) {
            case "org.bukkit.plugin.java.PluginClassLoader": {
                Class<?> bukkit = Class.forName("org.bukkit.Bukkit", false, loader);
                Class<?> plugin = Class.forName("org.bukkit.plugin.java.JavaPlugin", false, loader);
                Object owner = plugin.getMethod("getProvidingPlugin", Class.class).invoke(null, c);
                Object description = Class.forName("org.bukkit.plugin.Plugin", false, loader).getMethod("getDescription").invoke(owner);
                Object unsafe = bukkit.getMethod("getUnsafe").invoke(null);
                Class<?> unsafeValues = Class.forName("org.bukkit.UnsafeValues", false, loader);
                return (byte[]) unsafeValues
                        .getMethod("processClass", description.getClass(), String.class, byte[].class)
                        .invoke(unsafe, description, path, bytes);
            }
            case "io.papermc.paper.plugin.entrypoint.classloader.PaperPluginClassLoader": {
                ClassLoader server = loader.getClass().getClassLoader();
                Class<?> modifier = Class.forName("io.papermc.paper.plugin.entrypoint.classloader.ClassloaderBytecodeModifier", true, server);
                Class<?> meta = Class.forName("io.papermc.paper.plugin.configuration.PluginMeta", false, server);
                Object configuration = loader.getClass().getMethod("getConfiguration").invoke(loader);
                return (byte[]) modifier.getMethod("modify", meta, byte[].class)
                        .invoke(modifier.getMethod("bytecodeModifier").invoke(null), configuration, bytes);
            }
            default:
                return bytes;
        }
    }
}
