import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import org.jacoco.cli.internal.asm.AnnotationVisitor;
import org.jacoco.cli.internal.asm.ClassReader;
import org.jacoco.cli.internal.asm.ClassVisitor;
import org.jacoco.cli.internal.asm.Opcodes;
import org.jacoco.cli.internal.core.analysis.Analyzer;
import org.jacoco.cli.internal.core.analysis.CoverageBuilder;
import org.jacoco.cli.internal.core.analysis.ICounter;
import org.jacoco.cli.internal.core.analysis.ISourceFileCoverage;
import org.jacoco.cli.internal.core.data.ExecutionData;
import org.jacoco.cli.internal.core.data.ExecutionDataStore;
import org.jacoco.cli.internal.core.internal.data.CRC64;
import org.jacoco.cli.internal.core.internal.instr.InstrSupport;
import org.jacoco.cli.internal.core.tools.ExecFileLoader;

/**
 * Line coverage per {@code .exec}, for mc-test's results.json (commandcenter spec/50 §4.3). Run by the runner as a
 * single-file program on JaCoCo's own CLI jar:
 *
 * <pre>java -cp org.jacoco.cli-0.8.12-nodeps.jar CoverageReport.java --includes a.*:b.* [--excludes a.test.*] --classdump dir [--classdump dir]
 *     [--jar sut.jar]... --exec name=file.exec [--exec ...] --out report.json</pre>
 *
 * <p>Classes are read from {@code classdumpdir} — the bytes JaCoCo instrumented, so a class the loader rewrote before
 * JaCoCo saw it (Fabric's {@code @Environment} stripping, a mixin target) still matches its execution data — and,
 * for the classes that never loaded (so never reached the dump), from the deployed jars, nested jars included: they
 * have no data, so their bytes can't mismatch, and they show as not run instead of missing. A class annotated
 * {@code @Mixin} is not attributable — its body runs inside the class it targets — so its source file is reported as
 * {@code na}, never as uncovered. Only classes matching {@code --includes} (JaCoCo's {@code *}/{@code ?} patterns,
 * {@code :}-separated) count.
 *
 * <p>Output: {@code {classes:{dumped,jar,mixins}, na:[source], files:{source:[lines with code]},
 * execs:{name:{covered:{source:[lines]}, mismatches:[class]}}}} with sources as {@code package/File.java}.
 */
public final class CoverageReport {

    private static final String MIXIN = "Lorg/spongepowered/asm/mixin/Mixin;";

    /** One class the report reads: its bytes, and where its lines go. */
    private record Klass(String name, long id, byte[] bytes, String source, boolean mixin) {
    }

    public static void main(String[] args) throws IOException {
        List<Path> dumps = new ArrayList<>();
        List<Path> jars = new ArrayList<>();
        Map<String, Path> execs = new LinkedHashMap<>();
        List<Pattern> includes = new ArrayList<>();
        List<Pattern> excludes = new ArrayList<>();
        Path out = null;
        for (int i = 0; i < args.length; i++) {
            String value = i + 1 < args.length ? args[i + 1] : null;
            switch (args[i]) {
                case "--classdump" -> dumps.add(Path.of(value));
                case "--jar" -> jars.add(Path.of(value));
                case "--includes" -> includes.addAll(patterns(value));
                case "--excludes" -> excludes.addAll(patterns(value));
                case "--exec" -> {
                    int eq = value.indexOf('=');
                    execs.put(value.substring(0, eq), Path.of(value.substring(eq + 1)));
                }
                case "--out" -> out = Path.of(value);
                default -> {
                    System.err.println("unknown argument " + args[i]);
                    System.exit(2);
                }
            }
            i++;
        }
        if (out == null || execs.isEmpty() || includes.isEmpty()) {
            System.err.println("usage: CoverageReport --includes a.*:b.* --classdump dir [--jar sut.jar]... "
                    + "--exec name=file.exec [--exec ...] --out report.json");
            System.exit(2);
        }

        // The bytes that ran win; a jar fills in only the classes that never loaded.
        Map<String, Klass> classes = new TreeMap<>();
        int dumped = 0;
        for (Path dump : dumps) {
            if (!Files.isDirectory(dump)) {
                continue;
            }
            try (Stream<Path> walk = Files.walk(dump)) {
                for (Path f : (Iterable<Path>) walk.filter(p -> p.toString().endsWith(".class"))::iterator) {
                    Klass k = klass(Files.readAllBytes(f));
                    if (k != null && wanted(includes, excludes, k.name()) && !classes.containsKey(k.name())) {
                        classes.put(k.name(), k);
                        dumped++;
                    }
                }
            }
        }
        int fromJar = 0;
        for (Path jar : jars) {
            if (Files.isRegularFile(jar)) {
                fromJar += readJar(Files.newInputStream(jar), includes, excludes, classes);
            }
        }

        Set<String> na = new TreeSet<>();
        List<Klass> analyzed = new ArrayList<>();
        for (Klass k : classes.values()) {
            if (k.mixin()) {
                if (k.source() != null) {
                    na.add(k.source());
                }
            } else {
                analyzed.add(k);
            }
        }

        Map<String, TreeSet<Integer>> lines = new TreeMap<>();
        Map<String, Map<String, TreeSet<Integer>>> covered = new LinkedHashMap<>();
        Map<String, List<String>> mismatches = new LinkedHashMap<>();
        for (Map.Entry<String, Path> exec : execs.entrySet()) {
            ExecFileLoader loader = new ExecFileLoader();
            if (Files.isRegularFile(exec.getValue())) {
                loader.load(exec.getValue().toFile());
            }
            ExecutionDataStore store = loader.getExecutionDataStore();
            CoverageBuilder builder = new CoverageBuilder();
            Analyzer analyzer = new Analyzer(store, builder);
            for (Klass k : analyzed) {
                analyzer.analyzeClass(k.bytes(), k.name());
            }
            Map<String, TreeSet<Integer>> hit = new TreeMap<>();
            for (ISourceFileCoverage sf : builder.getSourceFiles()) {
                String source = sf.getPackageName().isEmpty() ? sf.getName() : sf.getPackageName() + "/" + sf.getName();
                if (na.contains(source)) {
                    continue;
                }
                for (int n = sf.getFirstLine(); n > 0 && n <= sf.getLastLine(); n++) {
                    int status = sf.getLine(n).getStatus();
                    if (status == ICounter.EMPTY) {
                        continue;
                    }
                    lines.computeIfAbsent(source, s -> new TreeSet<>()).add(n);
                    if (status == ICounter.FULLY_COVERED || status == ICounter.PARTLY_COVERED) {
                        hit.computeIfAbsent(source, s -> new TreeSet<>()).add(n);
                    }
                }
            }
            covered.put(exec.getKey(), hit);
            // Data for one of our classes under another id: those hits were lost (the bytes that ran aren't these).
            List<String> lost = new ArrayList<>();
            for (ExecutionData d : store.getContents()) {
                Klass k = classes.get(d.getName());
                if (k != null && !k.mixin() && k.id() != d.getId() && d.hasHits()) {
                    lost.add(d.getName());
                }
            }
            mismatches.put(exec.getKey(), lost);
        }

        try (Writer w = Files.newBufferedWriter(out, StandardCharsets.UTF_8)) {
            w.write("{\"classes\":{\"dumped\":" + dumped + ",\"jar\":" + fromJar + ",\"mixins\":"
                    + (classes.size() - analyzed.size()) + "},\"na\":");
            writeStrings(w, na);
            w.write(",\"files\":");
            writeLines(w, lines);
            w.write(",\"execs\":{");
            boolean first = true;
            for (String name : covered.keySet()) {
                w.write((first ? "" : ",") + quote(name) + ":{\"covered\":");
                writeLines(w, covered.get(name));
                w.write(",\"mismatches\":");
                writeStrings(w, mismatches.get(name));
                w.write("}");
                first = false;
            }
            w.write("}}\n");
        }
        System.out.println("CoverageReport: " + dumped + " classes from classdumpdir, " + fromJar + " from jars, "
                + na.size() + " mixin source(s) n/a, " + execs.size() + " exec(s) -> " + out);
    }

    /** Reads one jar (and the jars nested in it) into {@code classes}: only names not already there. */
    private static int readJar(InputStream in, List<Pattern> includes, List<Pattern> excludes, Map<String, Klass> classes)
            throws IOException {
        int added = 0;
        try (ZipInputStream zip = new ZipInputStream(in)) {
            for (ZipEntry e = zip.getNextEntry(); e != null; e = zip.getNextEntry()) {
                String entry = e.getName();
                if (entry.endsWith(".jar")) {
                    added += readJar(new ByteArrayInputStream(zip.readAllBytes()), includes, excludes, classes);
                } else if (entry.endsWith(".class") && !entry.startsWith("META-INF/versions/")) {
                    Klass k = klass(zip.readAllBytes());
                    if (k != null && wanted(includes, excludes, k.name()) && !classes.containsKey(k.name())) {
                        classes.put(k.name(), k);
                        added++;
                    }
                }
            }
        }
        return added;
    }

    /** Name, id, source file and whether it is a mixin; null for something that isn't a readable class. */
    private static Klass klass(byte[] bytes) {
        try {
            // JaCoCo's own reader: it copes with class files newer than its ASM, as JaCoCo itself does.
            ClassReader reader = InstrSupport.classReaderFor(bytes);
            String[] source = {null};
            boolean[] mixin = {false};
            reader.accept(new ClassVisitor(Opcodes.ASM9) {
                @Override
                public void visitSource(String file, String debug) {
                    source[0] = file;
                }

                @Override
                public AnnotationVisitor visitAnnotation(String descriptor, boolean visible) {
                    if (MIXIN.equals(descriptor)) {
                        mixin[0] = true;
                    }
                    return null;
                }
            }, ClassReader.SKIP_CODE | ClassReader.SKIP_FRAMES);
            String name = reader.getClassName();
            int slash = name.lastIndexOf('/');
            String path = source[0] == null ? null : (slash < 0 ? "" : name.substring(0, slash + 1)) + source[0];
            return new Klass(name, CRC64.classId(bytes), bytes, path, mixin[0]);
        } catch (RuntimeException e) {
            return null;
        }
    }

    /** JaCoCo's include syntax: {@code :}-separated, {@code *} any characters, {@code ?} one; on dotted names. */
    private static List<Pattern> patterns(String spec) {
        List<Pattern> out = new ArrayList<>();
        for (String p : spec.split(":")) {
            if (p.isBlank()) {
                continue;
            }
            StringBuilder re = new StringBuilder();
            for (char c : p.trim().toCharArray()) {
                re.append(c == '*' ? ".*" : c == '?' ? "." : Pattern.quote(String.valueOf(c)));
            }
            out.add(Pattern.compile(re.toString()));
        }
        return out;
    }

    /** Included, and not excluded (test code, generated code): JaCoCo's agent decides the same way. */
    private static boolean wanted(List<Pattern> includes, List<Pattern> excludes, String vmName) {
        return matches(includes, vmName) && !matches(excludes, vmName);
    }

    private static boolean matches(List<Pattern> includes, String vmName) {
        String dotted = vmName.replace('/', '.');
        for (Pattern p : includes) {
            if (p.matcher(dotted).matches()) {
                return true;
            }
        }
        return false;
    }

    private static void writeLines(Writer w, Map<String, TreeSet<Integer>> bySource) throws IOException {
        w.write("{");
        boolean first = true;
        for (Map.Entry<String, TreeSet<Integer>> e : bySource.entrySet()) {
            w.write((first ? "" : ",") + quote(e.getKey()) + ":[");
            boolean firstLine = true;
            for (int n : e.getValue()) {
                w.write((firstLine ? "" : ",") + n);
                firstLine = false;
            }
            w.write("]");
            first = false;
        }
        w.write("}");
    }

    private static void writeStrings(Writer w, Iterable<String> values) throws IOException {
        w.write("[");
        boolean first = true;
        for (String v : values) {
            w.write((first ? "" : ",") + quote(v));
            first = false;
        }
        w.write("]");
    }

    private static String quote(String s) {
        StringBuilder out = new StringBuilder("\"");
        for (char c : s.toCharArray()) {
            switch (c) {
                case '"' -> out.append("\\\"");
                case '\\' -> out.append("\\\\");
                default -> {
                    if (c < 0x20) {
                        out.append(String.format("\\u%04x", (int) c));
                    } else {
                        out.append(c);
                    }
                }
            }
        }
        return out.append('"').toString();
    }
}
