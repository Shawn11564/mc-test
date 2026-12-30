package io.mctest.hotswap;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.InputStream;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import javax.tools.JavaCompiler;
import javax.tools.SimpleJavaFileObject;
import javax.tools.ToolProvider;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The agent of this very JVM (see build.gradle.kts), asked over its socket as the dev session does. */
class HotSwapAgentTest {

    @TempDir
    Path dir;

    /** New names for each test: with two loaders holding one name, the agent rightly can't tell which is meant. */
    private static int tests;

    private final String name = "Demo" + ++tests;
    private final String later = "Later" + tests;
    private Class<?> demo;

    /** Class bytes of one version of the two demo classes. */
    private Map<String, byte[]> compile(String to, int multiplier, String extra) throws Exception {
        String source = "public class " + name + " { static int made = 0; int at(int l) { made++; return l * " + multiplier + "; } " + extra + " }"
                + " class " + later + " { static { " + name + ".made = 100; } static String say() { return \"later " + multiplier + "\"; } }";
        Path out = Files.createDirectories(dir.resolve(to));
        JavaCompiler javac = ToolProvider.getSystemJavaCompiler();
        SimpleJavaFileObject file = new SimpleJavaFileObject(URI.create("string:///" + name + ".java"), SimpleJavaFileObject.Kind.SOURCE) {
            @Override
            public CharSequence getCharContent(boolean ignore) {
                return source;
            }
        };
        assertTrue(javac.getTask(null, null, null, List.of("-d", out.toString()), null, List.of(file)).call());
        return Map.of(name, Files.readAllBytes(out.resolve(name + ".class")), later, Files.readAllBytes(out.resolve(later + ".class")));
    }

    @BeforeEach
    void load() throws Exception {
        compile("one", 2, "");
        demo = new URLClassLoader(new URL[] {dir.resolve("one").toUri().toURL()}, null).loadClass(name);
    }

    private int hit(Object on) throws Exception {
        var at = demo.getDeclaredMethod("at", int.class);
        at.setAccessible(true);
        return (int) at.invoke(on, 10);
    }

    private static List<String> ask(String token, String command, String sibling, Map<String, byte[]> classes) throws Exception {
        String[] where = Files.readString(Path.of(System.getProperty("hotswap.dir"), "agent")).trim().split(" ");
        StringBuilder request = new StringBuilder((token == null ? where[1] : token) + "\n" + command + "\nsibling " + sibling + "\n");
        classes.forEach((name, bytes) -> request.append("class ").append(name).append(' ').append(Base64.getEncoder().encodeToString(bytes)).append('\n'));
        try (Socket socket = new Socket("127.0.0.1", Integer.parseInt(where[0]))) {
            socket.getOutputStream().write((request + "end\n").getBytes(StandardCharsets.UTF_8));
            socket.shutdownOutput();
            InputStream in = socket.getInputStream();
            return new String(in.readAllBytes(), StandardCharsets.UTF_8).lines().toList();
        }
    }

    @Test
    void redefinesALoadedClassAndLoadsTheOtherWithoutInitializingIt() throws Exception {
        Object before = demo.getDeclaredConstructor().newInstance();
        assertEquals(20, hit(before));
        Map<String, byte[]> next = compile("two", 7, "");
        List<String> answer = ask(null, "redefine", name, next);
        assertEquals("ok", answer.get(answer.size() - 1), answer.toString());
        assertEquals(70, hit(before), "an object made by the old code runs the new one");
        var made = demo.getDeclaredField("made");
        made.setAccessible(true);
        assertEquals(2, made.get(null), "static values stay, and Later's initializer has not run");
        var say = Class.forName(later, true, demo.getClassLoader()).getDeclaredMethod("say");
        say.setAccessible(true);
        assertEquals("later 7", say.invoke(null), "a class not loaded yet doesn't come from the old jar");

        // What the JVM gives back is what it was given.
        String[] line = answer.stream().filter(l -> l.startsWith("class " + name + " ")).findFirst().orElseThrow().split(" ");
        assertArrayEquals(next.get(name), Base64.getDecoder().decode(line[3]));
        assertEquals("ok", ask(null, "read", name, next).get(2));
        assertEquals(70, hit(before), "reading changes nothing");
    }

    @Test
    void replacesNothingWhenTheJvmRefuses() throws Exception {
        Object object = demo.getDeclaredConstructor().newInstance();
        List<String> answer = ask(null, "redefine", name, compile("three", 9, "int extra;"));
        assertTrue(answer.get(0).startsWith("error java.lang.UnsupportedOperationException"), answer.toString());
        assertEquals(20, hit(object));
    }

    @Test
    void refusesAWrongTokenAndAnUnknownJar() throws Exception {
        assertEquals(List.of("error not authorized"), ask("nope", "read", name, Map.of()));
        assertTrue(ask(null, "read", "no.such.Class", Map.of()).get(0).contains("none of the jar's classes is loaded"));
    }
}
