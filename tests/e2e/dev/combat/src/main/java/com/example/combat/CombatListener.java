package com.example.combat;

import org.bukkit.entity.IronGolem;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.entity.EntityDamageByEntityEvent;
import org.bukkit.event.player.PlayerJoinEvent;

final class CombatListener implements Listener {
    private final Combat combat;

    CombatListener(Combat combat) {
        this.combat = combat;
    }

    @EventHandler
    public void onHit(EntityDamageByEntityEvent event) {
        if (!(event.getDamager() instanceof Player player) || !(event.getEntity() instanceof IronGolem)) return;
        event.setDamage(combat.damage.at(player.getLevel()));
        combat.eventDamage = event.getDamage();
        combat.handled += 1;
    }

    @EventHandler
    public void onJoin(PlayerJoinEvent event) {
        event.getPlayer().sendMessage("Welcome one");
    }
}
