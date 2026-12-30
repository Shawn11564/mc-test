/**
 * Provision a launchable Minecraft + Fabric client (the real F3 "ClientLauncher
 * real launch" work). This is the I/O half: it fetches Mojang's version manifest
 * + version JSON, downloads the client jar, libraries, and (optionally) the asset
 * bundle, fetches Fabric's loader profile + libraries, extracts the LWJGL natives,
 * and lays out a per-instance game dir whose `mods/` holds the SUT mod(s) + the
 * client MCTP agent jar. It returns a `ResolvedClient` the pure `ClientLauncher`
 * turns into a `java … KnotClient …` command.
 *
 * Content-addressed downloads are cached under `cacheDir` and shared across runs
 * (like the runner's `provision/jdk.ts`); only the small per-instance `mods/` is
 * rewritten each launch. `fetchImpl` is injectable so resolution is testable
 * without the network.
 */
import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, copyFileSync, readFileSync, writeFileSync, statSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, basename, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  pickVersion,
  selectLibraries,
  clientJar,
  fabricLibraries,
  pickFabricLoader,
  assetDownloads,
  mojangOs,
  type VersionManifest,
  type VersionJson,
  type FabricProfile,
  type FabricLoaderEntry,
  type AssetIndexJson,
  type ResolvedArtifact,
} from "./resolve.js";
import {
  isFabricLike,
  isModularLoader,
  loaderInstallerArtifact,
  mergeLaunchProfile,
  flattenArguments,
  substituteArgs,
  launchVars,
  type LoaderProfileJson,
} from "./loaders.js";
import { extractNatives } from "./unzip.js";
import type { ResolvedClient, LaunchProfile } from "./ClientLauncher.js";

const VERSION_MANIFEST_URL = "https://launchermeta.mojang.com/mc/game/version_manifest_v2.json";
const FABRIC_META = "https://meta.fabricmc.net/v2";

/** Inputs a modular-loader installer run needs (Forge/NeoForge — CI-gated). */
export interface RunInstallerInput {
  loader: "forge" | "neoforge";
  mc: string;
  loaderVersion: string;
  /** Where the installer should place loader libraries (the shared cache). */
  librariesDir: string;
  cacheDir: string;
  javaPath: string;
  fetchImpl: typeof fetch;
  onLog: (line: string) => void;
}

/** Options for provisioning a rendered client. */
export interface ProvisionOptions {
  mc: string;
  /**
   * Loader id. `fabric`/`quilt` use the simple KnotClient classpath launch (F3,
   * fully implemented). `forge`/`neoforge` use the modular installer launch (F4):
   * implemented + pure parts tested, the live installer run is CI-gated behind
   * `experimentalLoaders`/`MC_TEST_RENDERED_LOADERS` (else an honest skip).
   */
  loader?: string;
  /** Pin a loader version for reproducibility; else the newest stable for `mc`. */
  loaderVersion?: string;
  /** SUT mod jars to drop into the instance `mods/`. */
  mods?: string[];
  /** The client MCTP agent jar (e.g. `agent-client-fabric.jar`). */
  clientAgentJar?: string;
  /** Shared content cache (client jar/libraries/assets/natives). */
  cacheDir?: string;
  /** Per-instance game dirs root (each launch gets its own `mods/`). */
  workDir?: string;
  /** Explicit instance game dir (overrides the derived one). */
  gameDir?: string;
  /** `java` to launch with (default `"java"`; MC 1.21 needs Java 21). */
  javaPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Download the (large) asset bundle. Default `true`; `false` resolves only. */
  downloadAssets?: boolean;
  /** Parallel asset downloads (default 24). */
  concurrency?: number;
  onLog?: (line: string) => void;
  /** Injected `fetch` for tests (defaults to global `fetch`). */
  fetchImpl?: typeof fetch;
  /**
   * Modular loaders (forge/neoforge) to ACTUALLY launch (run the installer +
   * boot). Defaults to `MC_TEST_RENDERED_LOADERS` (comma-separated). A modular
   * loader NOT listed here honest-skips (`UNSUPPORTED_TARGET`) instead of running
   * — so the local/fast-CI path never boots a forge/neoforge client it can't, and
   * never fakes a green. The multi-loader CI lane opts in on a GL-capable host.
   */
  experimentalLoaders?: string[];
  /**
   * Test/CI seam for the CI-gated modular installer run. Defaults to a real
   * best-effort runner (`defaultRunInstaller`). Injected in unit tests to return a
   * fixture launcher profile with no JVM/network.
   */
  runInstaller?: (input: RunInstallerInput) => Promise<LoaderProfileJson>;
}

/** Loaders opted into a live launch via `MC_TEST_RENDERED_LOADERS` (comma list). */
function envRenderedLoaders(): string[] {
  return (process.env["MC_TEST_RENDERED_LOADERS"] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/** Default shared cache for provisioned client content. */
function defaultCacheDir(): string {
  return join(homedir(), ".mc-test", "cache", "clients");
}

async function fetchJson<T>(f: typeof fetch, url: string): Promise<T> {
  let res: Response;
  try { res = await f(url, { redirect: "follow" }); }
  catch (error) { throw new Error(`FETCH_FAILED: ${url}: ${String(error)}`, { cause: error }); }
  if (!res.ok) throw new Error(`FETCH_FAILED: HTTP ${res.status} for ${url}`);
  return (await res.json()) as T;
}

const DOWNLOAD_ATTEMPTS = 4;

/**
 * Download `url` → `dest` (cached: skips if present). Streams to a temp file then renames.
 * A client is thousands of files, so a dropped connection or a server error is tried again;
 * a refusal (4xx) is not.
 */
export async function download(f: typeof fetch, url: string, dest: string, retryDelayMs = 500): Promise<void> {
  if (existsSync(dest) && statSync(dest).size > 0) return; // cache hit
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  for (let attempt = 1; ; attempt++) {
    let refused = false;
    try {
      const res = await f(url, { redirect: "follow" });
      if (!res.ok || !res.body) {
        refused = res.status < 500 && res.status !== 429;
        throw new Error(`HTTP ${res.status}`);
      }
      await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(tmp));
      break;
    } catch (error) {
      if (refused || attempt >= DOWNLOAD_ATTEMPTS) {
        const cause = error instanceof Error && error.cause ? ` (${String(error.cause)})` : "";
        throw new Error(`DOWNLOAD_FAILED: ${error instanceof Error ? error.message : String(error)}${cause} for ${url}`, { cause: error });
      }
      await new Promise((res) => setTimeout(res, retryDelayMs * attempt));
    }
  }
  rmSync(dest, { force: true });
  // node:fs rename via copy+unlink to avoid cross-device issues is overkill here; use renameSync.
  (await import("node:fs")).renameSync(tmp, dest);
}

/** Run `fn` over `items` with bounded concurrency. */
async function pool<T>(items: T[], n: number, fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) {
      const idx = i++;
      if (idx >= items.length) return;
      const item = items[idx];
      if (item !== undefined) await fn(item, idx);
    }
  });
  await Promise.all(workers);
}

/**
 * Resolve + download everything needed to launch a Fabric client for `mc`, and
 * stage the instance `mods/`. Returns the `ResolvedClient` for `buildClientLaunch`.
 */
export async function provisionClient(opts: ProvisionOptions): Promise<ResolvedClient> {
  const f = opts.fetchImpl ?? fetch;
  const log = opts.onLog ?? (() => {});
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const loader = (opts.loader ?? "fabric").toLowerCase();
  const cacheDir = resolve(opts.cacheDir ?? defaultCacheDir());
  const librariesDir = join(cacheDir, "libraries");
  const assetsDir = join(cacheDir, "assets");
  const versionDir = join(cacheDir, "versions", opts.mc);
  // Native libraries are mapped into the running JVM. Re-extracting into a shared
  // cache truncates those files (SIGSEGV on Linux, EBUSY on Windows).
  const instanceDir = resolve(opts.gameDir ?? join(opts.workDir ?? join(tmpdir(), "mc-test-clients"), `${loader}-${opts.mc}`));
  opts = { ...opts, gameDir: instanceDir };
  const nativesDir = join(instanceDir, "natives");
  const javaPath = opts.javaPath ?? "java";
  const sep = platform === "win32" ? ";" : ":";
  const os = mojangOs(platform);

  // 1) Vanilla: manifest → version JSON → client jar + libraries + asset index.
  log(`Resolving Minecraft ${opts.mc} (cached metadata when available)…`);
  const metadataPath = join(versionDir, "minecraft.version.json");
  const installedMetadata = join(versionDir, `${opts.mc}.json`);
  let version: VersionJson;
  if (existsSync(metadataPath) || existsSync(installedMetadata)) {
    version = JSON.parse(readFileSync(existsSync(metadataPath) ? metadataPath : installedMetadata, "utf8")) as VersionJson;
    if (version.id !== opts.mc || !version.downloads?.client?.url) throw new Error(`Invalid cached Minecraft metadata: ${versionDir}`);
  } else {
    const manifest = await fetchJson<VersionManifest>(f, VERSION_MANIFEST_URL);
    const versionEntry = pickVersion(manifest, opts.mc);
    version = await fetchJson<VersionJson>(f, versionEntry.url);
  }
  if (!existsSync(metadataPath)) {
    mkdirSync(versionDir, { recursive: true });
    const temporary = `${metadataPath}.${randomUUID()}.part`;
    writeFileSync(temporary, JSON.stringify(version));
    try { renameSync(temporary, metadataPath); }
    finally { rmSync(temporary, { force: true }); }
  }
  const client = clientJar(version);
  const clientJarPath = join(versionDir, "client.jar");

  // 2) Loader resolution → the classpath, the main class, the libs to download,
  //    the natives, and (modular loaders only) the BootstrapLauncher launch profile.
  const resolved = isFabricLike(loader)
    ? resolveFabricLaunch(f, opts, version, librariesDir, clientJarPath, platform, arch, log)
    : isModularLoader(loader)
      ? resolveModularLaunch(loader as "forge" | "neoforge", opts, version, {
          librariesDir,
          clientJarPath,
          nativesDir,
          assetsDir,
          cacheDir,
          javaPath,
          sep,
          os,
          platform,
          arch,
          fetchImpl: f,
          log,
        })
      : Promise.reject(
          new Error(
            `UNSUPPORTED_TARGET: the in-process client launcher supports fabric/quilt/forge/neoforge ` +
              `(got '${loader}'). Honest-skip — see docs/DRIVERS.md.`,
          ),
        );
  const { loaderVersion, mainClass, classpath, downloadLibs, natives, launchProfile } = await resolved;

  // 3) Download the classpath jars (vanilla client + the loader's libraries).
  log(`Downloading client jar + ${downloadLibs.length} libraries…`);
  await download(f, client.url, clientJarPath);
  const concurrency = opts.concurrency ?? 24;
  await pool(downloadLibs, concurrency, async (lib) => {
    await download(f, lib.url, join(librariesDir, lib.path));
  });

  // 4) Extract natives into the natives dir.
  log(`Extracting ${natives.length} native bundle(s)…`);
  mkdirSync(nativesDir, { recursive: true });
  for (const nat of natives) {
    const jarPath = join(librariesDir, nat.path);
    await download(f, nat.url, jarPath);
    extractNatives(readFileSync(jarPath), (name, data) => writeFileSync(join(nativesDir, name), data));
  }

  // 5) Assets (the big bundle) — index + objects, content-addressed + cached.
  const assetIndexId = version.assets ?? version.assetIndex?.id ?? "legacy";
  if (version.assetIndex?.url) {
    const indexPath = join(assetsDir, "indexes", `${assetIndexId}.json`);
    await download(f, version.assetIndex.url, indexPath);
    if (opts.downloadAssets !== false) {
      const index = JSON.parse(readFileSync(indexPath, "utf8")) as AssetIndexJson;
      const objects = assetDownloads(index);
      log(`Downloading ${objects.length} asset objects…`);
      await pool(objects, concurrency, async (obj) => {
        await download(f, obj.url, join(assetsDir, obj.path));
      });
    } else {
      log("Skipping asset object download (downloadAssets=false).");
    }
  }

  // 6) Per-instance game dir: fresh mods/ with the SUT mods + the client agent (+ Fabric API on
  //    Fabric/Quilt, since both the agent and the SUT mods hard-depend on it).
  const gameDir = opts.gameDir ?? join(opts.workDir ?? join(tmpdir(), "mc-test-clients"), `${loader}-${opts.mc}`);
  const runtimeMods = [...(opts.mods ?? [])];
  if (isFabricLike(loader)) {
    const apiJar = await resolveFabricApiJar(f, opts.mc, cacheDir, log);
    if (apiJar) runtimeMods.push(apiJar);
  }
  stageMods(gameDir, runtimeMods, opts.clientAgentJar, log);
  stageMutedAudio(gameDir, log);

  return {
    mc: opts.mc,
    loader,
    loaderVersion,
    javaPath,
    mainClass,
    classpath,
    nativesDir,
    gameDir,
    assetsDir,
    assetIndex: assetIndexId,
    platform,
    ...(launchProfile ? { launchProfile } : {}),
  };
}

/** What a loader resolver contributes on top of the shared vanilla resolution. */
interface ResolvedLaunch {
  loaderVersion: string;
  mainClass: string;
  /** Absolute classpath entries to launch with. */
  classpath: string[];
  /** Library artifacts to download into `librariesDir`. */
  downloadLibs: ResolvedArtifact[];
  /** Native bundles to download + extract. */
  natives: ResolvedArtifact[];
  /** Modular loaders only: the BootstrapLauncher JVM + game args. */
  launchProfile?: LaunchProfile;
}

/** FABRIC / Quilt (F3): loader profile → KnotClient + maven libraries. */
async function resolveFabricLaunch(
  f: typeof fetch,
  opts: ProvisionOptions,
  version: VersionJson,
  librariesDir: string,
  clientJarPath: string,
  platform: NodeJS.Platform,
  arch: string,
  log: (l: string) => void,
): Promise<ResolvedLaunch> {
  const { classpath: vanillaLibs, natives } = selectLibraries(version, platform, arch);
  const loaderVersion = opts.loaderVersion ?? (await resolveFabricLoader(f, opts.mc));
  log(`Resolving Fabric loader ${loaderVersion} for ${opts.mc}…`);
  const profile = await fetchJson<FabricProfile>(
    f,
    `${FABRIC_META}/versions/loader/${opts.mc}/${loaderVersion}/profile/json`,
  );
  const fabricLibs = fabricLibraries(profile);
  return {
    loaderVersion,
    mainClass: profile.mainClass,
    classpath: [
      ...fabricLibs.map((l) => join(librariesDir, l.path)),
      ...vanillaLibs.map((l) => join(librariesDir, l.path)),
      clientJarPath,
    ],
    downloadLibs: [...vanillaLibs, ...fabricLibs],
    natives,
  };
}

/** Context the modular resolver needs (paths + the launch-var inputs). */
interface ModularCtx {
  librariesDir: string;
  clientJarPath: string;
  nativesDir: string;
  assetsDir: string;
  cacheDir: string;
  javaPath: string;
  sep: string;
  os: ReturnType<typeof mojangOs>;
  platform: NodeJS.Platform;
  arch: string;
  fetchImpl: typeof fetch;
  log: (l: string) => void;
}

/**
 * FORGE / NeoForge (F4): the modular installer launch. Unless the loader is opted
 * in (`experimentalLoaders` / `MC_TEST_RENDERED_LOADERS`), HONEST-SKIP with a
 * precise reason — the live launch needs the loader installer to run on a
 * GL-capable host (CI-gated), so locally/fast-CI we skip rather than crash or fake.
 * When opted in: run the installer → merge its profile onto vanilla → resolve the
 * classpath + substitute the launch args. The pure parts (merge/flatten/substitute)
 * are unit-tested; the installer run is the CI-gated seam.
 */
async function resolveModularLaunch(
  loader: "forge" | "neoforge",
  opts: ProvisionOptions,
  version: VersionJson,
  ctx: ModularCtx,
): Promise<ResolvedLaunch> {
  const optedIn = (opts.experimentalLoaders ?? envRenderedLoaders()).includes(loader);
  if (!optedIn) {
    const installer = loaderInstallerArtifact(loader, opts.mc, opts.loaderVersion ?? "latest");
    throw new Error(
      `UNSUPPORTED_TARGET: ${loader} rendered-client launch is CI-gated — it needs the ${loader} ` +
        `installer to run on a GL-capable host (resolved installer: ${installer.url}). Enable on a ` +
        `capable runner with MC_TEST_RENDERED_LOADERS=${loader}. Honest-skip — see docs/DRIVERS.md.`,
    );
  }
  if (!opts.loaderVersion) {
    throw new Error(
      `INVALID_PARAMS: ${loader} needs an explicit loaderVersion (e.g. forge "47.2.0", neoforge "21.1.66").`,
    );
  }
  const runInstaller = opts.runInstaller ?? defaultRunInstaller;
  ctx.log(`Running ${loader} installer ${opts.loaderVersion} for ${opts.mc} (CI-gated)…`);
  const profile = await runInstaller({
    loader,
    mc: opts.mc,
    loaderVersion: opts.loaderVersion,
    librariesDir: ctx.librariesDir,
    cacheDir: ctx.cacheDir,
    javaPath: ctx.javaPath,
    fetchImpl: ctx.fetchImpl,
    onLog: ctx.log,
  });
  const merged = mergeLaunchProfile(version, profile);
  const { classpath: allLibs, natives } = selectLibraries(
    { ...version, libraries: merged.libraries },
    ctx.platform,
    ctx.arch,
  );
  // The vanilla MC jar on a FORGE/NeoForge classpath MUST be named `<mc>.jar` (e.g. `1.20.1.jar`),
  // NOT `client.jar`. FML's SecureModuleClassLoader claims the game jar as the `minecraft` module via
  // its `-DignoreList`; a jar literally named `client.jar` instead auto-modules as `client` and then
  // duplicates `com.mojang.blaze3d.platform` against forge's `minecraft` module → a launch-time
  // `ResolutionException`. The loader installer already writes a correctly-named `versions/<mc>/<mc>.jar`;
  // mirror that name (copy our downloaded `client.jar` to it when absent) so the classpath matches what
  // the official launcher hands BootstrapLauncher.
  const vanillaJar = join(dirname(ctx.clientJarPath), `${opts.mc}.jar`);
  if (!existsSync(vanillaJar) && existsSync(ctx.clientJarPath)) copyFileSync(ctx.clientJarPath, vanillaJar);
  // Deduplicate classpath entries by path. Merging the loader profile onto vanilla concatenates two
  // library lists that overlap (both pin e.g. guava/gson at the same coord), so the same jar path can
  // appear twice. NeoForge's BootstrapLauncher 2.0.2 / SecureJar builds a path→metadata map and THROWS
  // `IllegalStateException: Duplicate key …guava….jar` on a repeat (Forge 1.1.2 silently tolerated it).
  // First occurrence wins — loader libraries precede vanilla in the merge, so the loader's pin is kept.
  const classpath = [...new Set([...allLibs.map((l) => join(ctx.librariesDir, l.path)), vanillaJar])];
  const gameDir = opts.gameDir ?? join(opts.workDir ?? join(tmpdir(), "mc-test-clients"), `${loader}-${opts.mc}`);
  const vars = launchVars({
    librariesDir: ctx.librariesDir,
    classpathSeparator: ctx.sep,
    versionName: profile.id,
    nativesDir: ctx.nativesDir,
    gameDir,
    assetsDir: ctx.assetsDir,
    assetIndex: version.assets ?? version.assetIndex?.id ?? "legacy",
    classpath: classpath.join(ctx.sep),
  });
  // The vanilla MC jar is on the classpath (it carries the net.minecraft/blaze3d classes that
  // neither client-extra nor the forge patch jar contains), but it must NOT be turned into its own
  // automatic module — FML claims those packages for the `minecraft` module, so a second module from
  // the same jar is a split-package `ResolutionException`. Forge's `-DignoreList` is exactly the
  // mechanism for "leave this classpath entry off the module path for FML to own"; the installer
  // profile lists `client-extra`/`forge-`/`<version_name>.jar` but NOT the inherited vanilla jar, so
  // we append its basename here. (BootstrapLauncher matches ignoreList entries as filename substrings.)
  const vanillaJarName = basename(vanillaJar);
  const jvmArgs = substituteArgs(flattenArguments(merged.jvm, ctx.os), vars).map((a) =>
    a.startsWith("-DignoreList=") ? `${a},${vanillaJarName}` : a,
  );
  return {
    loaderVersion: opts.loaderVersion,
    mainClass: merged.mainClass,
    classpath,
    downloadLibs: allLibs,
    natives,
    launchProfile: {
      jvmArgs,
      gameArgs: substituteArgs(flattenArguments(merged.game, ctx.os), vars),
    },
  };
}

/**
 * The real (best-effort, CI-gated) modular installer runner: download the loader
 * installer jar and run it in client mode against a cache install dir, then read the
 * launcher profile it writes (`versions/<id>/<id>.json`). This is the F4 analogue of
 * F3's CI-gated Fabric rendered launch — implemented for a GL/toolchain-capable
 * runner, NOT verified on the offline box; the multi-loader CI lane exercises it.
 * Forge uses `--installClient <dir>`; NeoForge uses `--install-client <dir>`.
 */
async function defaultRunInstaller(input: RunInstallerInput): Promise<LoaderProfileJson> {
  const installTargetEarly = input.cacheDir;
  // Idempotent: the install is slow (installer download + decompile/patch processors), so if a prior
  // run already wrote the loader launcher profile, reuse it rather than re-installing.
  const cached = readLoaderProfile(join(installTargetEarly, "versions"), input.mc);
  if (cached) {
    input.onLog(`Reusing cached ${input.loader} install (${join(installTargetEarly, "versions")})`);
    return cached;
  }
  const installer = loaderInstallerArtifact(input.loader, input.mc, input.loaderVersion);
  const installerJar = join(input.cacheDir, "loaders", input.loader, input.loaderVersion, "installer.jar");
  await download(input.fetchImpl, installer.url, installerJar);

  // The Forge/NeoForge installer's client mode installs into a real Minecraft launcher
  // directory: it both REQUIRES a `launcher_profiles.json` to exist there ("you need to run
  // the launcher first!" → exit 1 otherwise) and writes the loader's patched libraries under
  // `<dir>/libraries`. We therefore install into the SHARED client cache dir, whose `libraries`
  // IS the launch classpath's `librariesDir` — so the forge-generated artifacts (a patched
  // client jar, forge universal, etc. that are NOT on any maven) land exactly where the launch
  // resolves them, and the later maven `download()` for the merged libraries simply cache-hits.
  const installTarget = input.cacheDir;
  mkdirSync(installTarget, { recursive: true });
  const profilesFile = join(installTarget, "launcher_profiles.json");
  if (!existsSync(profilesFile)) {
    writeFileSync(
      profilesFile,
      JSON.stringify({ profiles: {}, selectedProfileName: "", clientToken: "", authenticationDatabase: {} }),
    );
  }

  const { spawn } = await import("node:child_process");
  const flag = input.loader === "forge" ? "--installClient" : "--install-client";
  const installerLog = `${installerJar}.run.log`;
  const logStream = createWriteStream(installerLog, { flags: "w" });
  input.onLog(`java -jar ${installerJar} ${flag} ${installTarget}`);
  let tail = "";
  await new Promise<void>((resolveRun, reject) => {
    const child = spawn(input.javaPath, ["-jar", installerJar, flag, installTarget], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const onData = (chunk: Buffer): void => {
      const text = chunk.toString();
      logStream.write(text);
      tail = (tail + text).slice(-2000); // keep the last ~2KB for the error message
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", reject);
    child.once("exit", (code) => {
      logStream.end();
      if (code === 0) resolveRun();
      else reject(new Error(`INSTALLER_FAILED: ${input.loader} installer exited ${code ?? "?"} — ${tail.trim()}`));
    });
  });
  // The installer writes one or more profiles under <installTarget>/versions/<id>/<id>.json;
  // pick the loader profile (the one that inheritsFrom the vanilla version, not the vanilla id).
  const versionsDir = join(installTarget, "versions");
  const profile = readLoaderProfile(versionsDir, input.mc);
  if (profile) return profile;
  throw new Error(`INSTALLER_PROFILE_NOT_FOUND: no ${input.loader} launcher profile under ${versionsDir}`);
}

/**
 * Read the loader launcher profile the installer wrote under `<versionsDir>/<id>/<id>.json`: the one
 * that `inheritsFrom` the vanilla `mc` (or whose id isn't the vanilla id) — i.e. the forge/neoforge
 * profile, not the vanilla one the installer also drops. Returns null if none is present yet.
 */
function readLoaderProfile(versionsDir: string, mc: string): LoaderProfileJson | null {
  const ids = existsSync(versionsDir) ? readdirSync(versionsDir) : [];
  for (const id of ids) {
    const p = join(versionsDir, id, `${id}.json`);
    if (!existsSync(p)) continue;
    const profile = JSON.parse(readFileSync(p, "utf8")) as LoaderProfileJson;
    // The loader (forge/neoforge) profile both INHERITS the vanilla `mc` AND launches via
    // BootstrapLauncher. Match BOTH: the install target dir is SHARED across loaders, so it can hold
    // OTHER versions' profiles too (e.g. a forge 1.20.1 install's `1.20.1-forge-47.2.0` + vanilla
    // `1.20.1` profiles sitting next to a neoforge 1.21.1 one). The previous loose `id !== mc` match
    // returned the first foreign profile (the forge/vanilla 1.20.1 one) for a 1.21.1 neoforge read,
    // contaminating the launch classpath with the wrong loader's libraries.
    const isModular = (profile.mainClass ?? "").toLowerCase().includes("bootstraplauncher");
    if (profile.inheritsFrom === mc && isModular) return profile;
  }
  return null;
}

/** Newest stable Fabric loader version for `mc` (Fabric meta loader list). */
async function resolveFabricLoader(f: typeof fetch, mc: string): Promise<string> {
  const loaders = await fetchJson<FabricLoaderEntry[]>(f, `${FABRIC_META}/versions/loader/${mc}`);
  return pickFabricLoader(loaders);
}

/** Fabric's maven (hosts the production, intermediary-mapped Fabric API mod jar). */
const FABRIC_MAVEN = "https://maven.fabricmc.net";

/**
 * Resolve + download the **Fabric API** mod jar for `mc` and return its cached path. The client-fabric
 * agent AND the SUT mods declare `depends: fabric-api`, so a Fabric/Quilt client refuses to launch
 * (`HARD_DEP_NO_CANDIDATE … fabric-api`) without it staged into `mods/`. Versions look like
 * `0.103.0+1.21.1`; we pick the newest whose `+<mc>` suffix matches. Robust: returns `null` (with a
 * warning) if it cannot resolve, so the boot still attempts (and fails loudly at the loader) rather
 * than the provisioner throwing.
 */
async function resolveFabricApiJar(
  f: typeof fetch,
  mc: string,
  cacheDir: string,
  log: (l: string) => void,
): Promise<string | null> {
  let version: string | undefined;
  try {
    const res = await f(`${FABRIC_MAVEN}/net/fabricmc/fabric-api/fabric-api/maven-metadata.xml`, {
      redirect: "follow",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    const all = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]!);
    const matching = all.filter((v) => v.endsWith(`+${mc}`)); // metadata is ascending → newest last
    version = matching[matching.length - 1];
  } catch (err) {
    log(`Could not resolve fabric-api for ${mc}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!version) {
    log(`WARN: no fabric-api build found for ${mc}; mods depending on it will fail to load.`);
    return null;
  }
  const jar = join(cacheDir, "fabric-api", `fabric-api-${version}.jar`);
  log(`Resolving Fabric API ${version} for ${mc}…`);
  await download(f, `${FABRIC_MAVEN}/net/fabricmc/fabric-api/fabric-api/${version}/fabric-api-${version}.jar`, jar);
  return jar;
}

/** Reset the instance `mods/` to exactly the SUT mods + the client agent jar. */
function stageMods(gameDir: string, mods: string[], agentJar: string | undefined, log: (l: string) => void): void {
  const modsDir = join(gameDir, "mods");
  mkdirSync(modsDir, { recursive: true });
  // Clear any stale jars so a re-run never carries an old mod.
  for (const entry of existsSync(modsDir) ? readdirSync(modsDir) : []) {
    if (entry.endsWith(".jar")) rmSync(join(modsDir, entry), { force: true });
  }
  const all = [...mods, ...(agentJar ? [agentJar] : [])];
  for (const src of all) {
    if (!existsSync(src)) {
      throw new Error(`MOD_JAR_MISSING: ${src} — build it before launching the rendered client`);
    }
    copyFileSync(src, join(modsDir, basename(src)));
  }
  log(`Staged ${all.length} mod jar(s) into ${modsDir}`);
}

/**
 * `options.txt` with the master sound category zeroed: an automated test client
 * must not play audio on the machine it runs on. Master gain covers every
 * category, so one line silences the whole client. Any other line the game has
 * written (or a previous run left) is preserved — only the master volume is
 * pinned. Pure, so the merge is testable without a filesystem.
 */
export function mutedOptionsTxt(existing: string | null): string {
  const muted = "soundCategory_master:0.0";
  const lines = (existing ?? "").split(/\r?\n/).filter((l) => l !== "");
  const idx = lines.findIndex((l) => l.startsWith("soundCategory_master:"));
  if (idx >= 0) lines[idx] = muted;
  else lines.push(muted);
  return lines.join("\n") + "\n";
}

/**
 * The options an automated client always runs with, whatever a previous run left:
 * it never pauses when it loses focus, and it skips the first-run tutorial toasts
 * and onboarding screens, which would otherwise sit over the GUI in every
 * screenshot and recording (commandcenter spec/53). Pure.
 */
export const AUTOMATED_CLIENT_OPTIONS: Record<string, string> = {
  pauseOnLostFocus: "false",
  tutorialStep: "none",
  joinedFirstServer: "true",
  onboardAccessibility: "false",
  skipMultiplayerWarning: "true",
};

export function automatedOptionsTxt(existing: string | null): string {
  const keys = Object.keys(AUTOMATED_CLIENT_OPTIONS);
  const kept = (existing ?? "").split(/\r?\n/).filter((line) => line && !keys.some((k) => line.startsWith(`${k}:`)));
  return kept.concat(keys.map((k) => `${k}:${AUTOMATED_CLIENT_OPTIONS[k]}`)).join("\n") + "\n";
}

/**
 * Write the muted `options.txt` into the instance game dir. The instance is
 * mc-test's own (per-loader, per-version, under the work dir), never the user's
 * launcher profile, so persisting the mute here silences no one's real game.
 * `MC_TEST_CLIENT_SOUND=1` opts back in for a human deliberately listening.
 */
function stageMutedAudio(gameDir: string, log: (l: string) => void): void {
  mkdirSync(gameDir, { recursive: true });
  const path = join(gameDir, "options.txt");
  const existing = existsSync(path) ? readFileSync(path, "utf8") : null;
    const active = automatedOptionsTxt(existing);
    if (process.env["MC_TEST_CLIENT_SOUND"] === "1") {
      writeFileSync(path, active);
      log("MC_TEST_CLIENT_SOUND=1 — leaving client audio audible.");
      return;
    }
    writeFileSync(path, mutedOptionsTxt(active));
  log("Muted client audio (options.txt soundCategory_master:0.0).");
}

/** Re-export for callers/tests that want the resolved shape. */
export type { ResolvedClient } from "./ClientLauncher.js";
export type { ResolvedArtifact } from "./resolve.js";
