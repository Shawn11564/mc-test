package com.example.combat;

/** Made once at startup, asked on every hit. */
final class Damage {
    double at(int level) {
        double multiplier = 2;
        return level * multiplier;
    }
}
