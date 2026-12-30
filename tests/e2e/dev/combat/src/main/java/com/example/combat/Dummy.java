package com.example.combat;

import org.bukkit.Location;
import org.bukkit.entity.IronGolem;

/** What a hit lands on. */
final class Dummy {
    final IronGolem golem;

    Dummy(Location at) {
        golem = at.getWorld().spawn(at, IronGolem.class);
        golem.setAI(false);
        golem.setCustomName("Dummy one");
    }
}
