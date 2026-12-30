package io.mctest.agent.serverneoforge.truth;

import io.mctest.agent.core.McTestException;
import io.mctest.agent.serverneoforge.mappings.Names;
import java.lang.reflect.Method;
import java.util.*;

/** Optional read-only adapter. No compile-time SUT dependency and no access to private mod state.
 * Reads on the server thread. Omits clocks and random ids from exploration fingerprints.
 * Missing/incompatible APIs fail explicitly rather than manufacturing an empty state.
 */
public final class MapFactionsState {
    private static final String ROOT = "dev.mrshawn.mapfactions.";
    private final Names names;
    private Object org;
    private Object claims;

    public MapFactionsState(Names names) { this.names = names; }

    public Object query(String query, Map<String, Object> args) throws McTestException {
        try {
            org = invoke(type("org.OrgData"), "get", names.stateServer());
            claims = invoke(type("claim.ClaimData"), "get", names.stateServer());
            String name = String.valueOf(args.getOrDefault("name", "Alice"));
            Object result;
            String[] parts = query.substring("mapfactions.".length()).split("\\.");
            switch (parts[0]) {
                case "snapshot" -> {
                    Map<String, Object> snapshot = new TreeMap<>();
                    snapshot.put("factions", factions());
                    snapshot.put("houses", houses());
                    snapshot.put("claims", claimRows());
                    Map<String, Object> players = new TreeMap<>();
                    for (String player : String.valueOf(args.getOrDefault("players", "Alice,Bob")).split(",")) players.put(player.trim(), player(player.trim()));
                    snapshot.put("players", players);
                    result = snapshot;
                }
                case "player" -> result = player(name);
                case "factions" -> result = factions();
                case "houses" -> result = houses();
                case "claims" -> result = claimRows();
                case "faction" -> result = faction(invoke(org, "factionByName", name));
                case "house" -> result = house(invoke(org, "houseByName", name));
                default -> throw new IllegalArgumentException("Unknown MapFactions query: " + query);
            }
            // Optional field traversal, e.g. mapfactions.player.faction or mapfactions.faction.members.
            for (int i = 1; i < parts.length; i++) {
                if ("count".equals(parts[i]) && result instanceof Collection<?> values) result = values.size();
                else if (result instanceof Map<?, ?> map && map.containsKey(parts[i])) result = map.get(parts[i]);
                else throw new IllegalArgumentException("Unknown field: " + parts[i]);
            }
            return result;
        } catch (Exception error) {
            throw McTestException.assertFailed("MapFactions read-only probe failed: " + error);
        }
    }

    private Object player(String name) throws Exception {
        UUID id = UUID.nameUUIDFromBytes(("OfflinePlayer:" + name).getBytes(java.nio.charset.StandardCharsets.UTF_8));
        Object online = names.statePlayer(name);
        if (online != null) id = (UUID) invoke(online, "getUUID");
        Object faction = invoke(org, "factionOf", id), house = invoke(org, "houseOf", id);
        Map<String, Object> row = new TreeMap<>();
        row.put("online", online != null);
        row.put("faction", faction == null ? null : invoke(faction, "name"));
        row.put("house", house == null ? null : invoke(house, "name"));
        row.put("leader", faction != null && id.equals(invoke(faction, "leader")));
        row.put("head", house != null && id.equals(invoke(house, "head")));
        row.put("factionInvite", orgName("faction", invoke(type("org.OrgService"), "pendingFactionInvite", id)));
        row.put("houseInvite", orgName("house", invoke(type("org.OrgService"), "pendingHouseInvite", id)));
        List<String> member = new ArrayList<>(), manage = new ArrayList<>();
        if (online != null) for (Object claim : values(invoke(claims, "all"))) {
            String area = areaKey(invoke(claim, "area"));
            if (Boolean.TRUE.equals(invoke(type("claim.ClaimPermissions"), "isMember", online, claim))) member.add(area);
            if (Boolean.TRUE.equals(invoke(type("claim.ClaimPermissions"), "canManage", online, claim))) manage.add(area);
        }
        Collections.sort(member); Collections.sort(manage);
        row.put("memberClaims", member); row.put("managedClaims", manage);
        return row;
    }

    private List<Object> factions() throws Exception {
        List<Object> rows = new ArrayList<>();
        for (Object value : values(invoke(org, "factions"))) rows.add(faction(value));
        return sorted(rows);
    }

    private Object faction(Object value) throws Exception {
        if (value == null) return null;
        Map<String, Object> row = new TreeMap<>();
        row.put("name", invoke(value, "name"));
        row.put("bank", orgName("bank", invoke(value, "bank")));
        row.put("leader", names.statePlayerName((UUID) invoke(value, "leader")));
        row.put("members", playerNames(invoke(value, "members")));
        Object economy = invoke(type("economy.EconomyData"), "get", names.stateServer());
        Object budget = invoke(economy, "budget", invoke(value, "id"));
        row.put("money", budget == null ? 0L : invoke(budget, "money"));
        row.put("debt", budget == null ? 0L : invoke(budget, "debt"));
        return row;
    }

    private List<Object> houses() throws Exception {
        List<Object> rows = new ArrayList<>();
        for (Object value : values(invoke(org, "houses"))) rows.add(house(value));
        return sorted(rows);
    }

    private Object house(Object value) throws Exception {
        if (value == null) return null;
        Map<String, Object> row = new TreeMap<>();
        row.put("name", invoke(value, "name"));
        row.put("faction", orgName("faction", invoke(value, "faction")));
        row.put("head", names.statePlayerName((UUID) invoke(value, "head")));
        row.put("members", playerNames(invoke(value, "members")));
        row.put("canClaim", invoke(value, "canClaim"));
        row.put("relicPlaced", ((Optional<?>) invoke(value, "relic")).isPresent());
        return row;
    }

    private List<Object> claimRows() throws Exception {
        List<Object> rows = new ArrayList<>();
        for (Object value : values(invoke(claims, "all"))) {
            Map<String, Object> row = new TreeMap<>();
            row.put("area", areaKey(invoke(value, "area")));
            row.put("faction", orgName("faction", invoke(value, "faction")));
            row.put("house", orgName("house", invoke(value, "house")));
            for (String field : List.of("property", "state", "health", "maxHealth", "isUnpaid")) row.put(field, String.valueOf(invoke(value, field)));
            row.put("holder", invoke(invoke(value, "holder"), "type"));
            rows.add(row);
        }
        return sorted(rows);
    }

    private String areaKey(Object area) throws Exception {
        Object dimension = invoke(invoke(area, "dimension"), "location");
        return dimension + ":" + invoke(area, "scale") + ":" + invoke(area, "centerX") + ":" + invoke(area, "centerZ");
    }

    private Object orgName(String kind, Object id) throws Exception {
        if (id == null) return null;
        Object value = invoke(org, kind, id);
        return value == null ? null : invoke(value, "name");
    }

    private List<String> playerNames(Object ids) {
        List<String> out = new ArrayList<>();
        for (Object id : values(ids)) out.add(names.statePlayerName((UUID) id));
        Collections.sort(out); return out;
    }

    private static Collection<?> values(Object value) { return (Collection<?>) value; }
    private static List<Object> sorted(List<Object> rows) { rows.sort(Comparator.comparing(Object::toString)); return rows; }
    private static Class<?> type(String name) throws ClassNotFoundException { return Class.forName(ROOT + name); }
    private static Object invoke(Object target, String name, Object... args) throws Exception {
        Class<?> type = target instanceof Class<?> cls ? cls : target.getClass();
        for (Method method : type.getMethods()) {
            if (!method.getName().equals(name) || method.getParameterCount() != args.length) continue;
            boolean matches = true;
            for (int i = 0; i < args.length; i++) if (args[i] != null && !method.getParameterTypes()[i].isInstance(args[i])) matches = false;
            if (matches) return method.invoke(target instanceof Class<?> ? null : target, args);
        }
        throw new NoSuchMethodException(type.getName() + "." + name);
    }
}
