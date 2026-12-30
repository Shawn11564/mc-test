package com.example.combat;

import io.mctest.agent.core.McTestFixtureProvider;
import io.mctest.agent.core.McTestStateProvider;
import java.util.Map;
import org.bukkit.Bukkit;
import org.bukkit.Material;
import org.bukkit.entity.Player;
import org.bukkit.inventory.Inventory;
import org.bukkit.inventory.ItemStack;
import org.bukkit.inventory.meta.ItemMeta;
import org.bukkit.plugin.ServicePriority;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * The plugin tests/e2e/run-dev-hotswap.mjs edits: one place for each row of the decision table in
 * docs/PERSISTENT_DEV_PLAN.md, and a query that shows what each of them really did.
 */
public final class Combat extends JavaPlugin implements McTestStateProvider, McTestFixtureProvider {

    final Damage damage = new Damage();
    String enabledAs;
    int reward;
    int handled;
    double eventDamage;
    double healthLost;
    String targetName;

    @Override
    public void onEnable() {
        enabledAs = "enabled one";
        saveDefaultConfig();
        reward = getConfig().getInt("reward");
        getServer().getPluginManager().registerEvents(new CombatListener(this), this);
        getCommand("hit").setExecutor((sender, command, label, args) -> {
            hit((Player) sender);
            return true;
        });
        getCommand("kit").setExecutor((sender, command, label, args) -> {
            openKit((Player) sender);
            return true;
        });
        getServer().getServicesManager().register(McTestStateProvider.class, this, this, ServicePriority.Normal);
        getServer().getServicesManager().register(McTestFixtureProvider.class, this, this, ServicePriority.Normal);
    }

    /** The controlled hit: a level 10 player, a fresh golem without armor. */
    private void hit(Player player) {
        player.setLevel(10);
        Dummy dummy = new Dummy(player.getLocation());
        double before = dummy.golem.getHealth();
        dummy.golem.damage(1, player);
        healthLost = before - dummy.golem.getHealth();
        targetName = dummy.golem.getCustomName();
        dummy.golem.remove();
    }

    private void openKit(Player player) {
        Inventory menu = Bukkit.createInventory(null, 9, "Kit");
        ItemStack sword = new ItemStack(Material.IRON_SWORD);
        ItemMeta meta = sword.getItemMeta();
        meta.setDisplayName("Kit sword");
        sword.setItemMeta(meta);
        menu.setItem(4, sword);
        player.openInventory(menu);
    }

    /** Called by name only, so nothing in the code shows when it runs. */
    public int bonus() {
        return 7;
    }

    @Override
    public Object query(String query, Map<String, Object> args) throws Exception {
        return switch (query) {
            case "combat.enabledAs" -> enabledAs;
            case "combat.reward" -> reward;
            case "combat.handled" -> handled;
            case "combat.eventDamage" -> eventDamage;
            case "combat.healthLost" -> healthLost;
            case "combat.targetName" -> targetName;
            case "combat.bonus" -> getClass().getMethod("bon" + "us").invoke(this);
            default -> throw new IllegalArgumentException("unknown query " + query);
        };
    }

    @Override
    public boolean supports(String fixture) {
        return fixture.equals("combat.clear");
    }

    @Override
    public Object apply(String fixture, Map<String, Object> args) {
        handled = 0;
        eventDamage = 0;
        healthLost = 0;
        targetName = null;
        return null;
    }

    @Override
    public void undo(String handle) {}
}
