# Projects that are quick to change

How to lay out a plugin or mod so that most edits load without a restart in an `mc-test dev` session with
[hot swap](DEV_SESSIONS.md#hot-swap). This is advice for new projects and for code you are changing anyway. Existing code
works as it is, with more restarts.

The idea: a small part runs once at startup and rarely changes; the rest runs on every use and changes often. Keep them in
different methods, and better in different classes.

## The startup layer

These run once, or are read once, so an edit to them always restarts:

- `onEnable`, mod entrypoints, static initializers and `static final` constants;
- registering listeners, commands, recipes, blocks, items and entities;
- network channels and the shape of their packets, on both sides;
- Mixins, access wideners and the plugin or mod descriptor;
- config defaults and other resources.

Keep this layer thin. It says *what* exists and hands the work to something else:

```java
@Override public void onEnable() {
    getServer().getPluginManager().registerEvents(new CombatListener(damage), this);
    getCommand("kit").setExecutor(new KitCommand(kits));
}
```

A Mixin should be one call into an ordinary class. The Mixin then stays as it is while you change that class.

## The part you change

Combat formulas, abilities, menus, rewards and match rules belong in methods that run on each use.

- **Compute on use.** A value worked out in a constructor, or kept in a field at startup, stays old after a swap.

  ```java
  // Restarts: the constant is copied into its callers when they are compiled.
  static final double MULTIPLIER = 2;

  // Hot-swaps: every hit asks.
  double damage(int level) { return level * 2; }
  ```

- **Build menus when they open**, from a method the command or click calls. An open menu stays as it is; reopen it.
- **Keep startup out of it.** If `onEnable` also calls the method, say to fill a cache, an edit to it restarts, because
  what startup did is not redone.
- **Expect a restart for structure.** A new field, method, lambda or class can't go into a running JVM. Add the empty
  method first, take that one restart, then fill it in as often as you like.
- **Prefer direct calls.** `dev apply` follows calls through your own classes and interfaces, but not through reflection
  or into a scheduler or library that calls you back. Such a method restarts unless `dev.hotSwap.live` names it.

## Work that outlives a call

A swap replaces code, not what the old code left running. A clean check needs that gone too, so give each of these one
owner and one method that ends it:

| What | Own it like this |
|---|---|
| Scheduled tasks | Keep every task handle in the feature that started it. Cancel them when its match, fight or player ends. |
| Caches and per-player maps | Remove a player's entry when they leave. A cache can be emptied without losing anything. |
| Spawned entities, boss bars, scoreboards | Remember what you made, and remove it by that list. |
| Saved data | Load and save in one place. Give the format a version, and test the first join with a player who has none. |
| Client mods | Forget the server's state on disconnect: the client process outlives many servers. |

Then `onDisable` calls those methods, and so can a test fixture. That fixture (`dev.reset`) and a few probes
(`dev.probes`) are what turn a clean restart between checks into a quick reset; see
[Making resets fast](DEV_SESSIONS.md#making-resets-fast).

## When it isn't worth it

- Don't add an interface or a class only for this. Splitting a method usually does it.
- Don't build your own class reloading or use `/reload`. A restart takes seconds and is always right.
- Third-party mods and plugins stay on the restart path.
- Before calling a change finished, run `mc-test run`, which starts the packaged jar from nothing.
