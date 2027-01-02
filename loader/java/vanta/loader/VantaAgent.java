package vanta.loader;

import java.io.IOException;
import java.lang.instrument.Instrumentation;
import java.lang.reflect.Method;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Vanta Runtime (Java Agent).
 *
 * Загружается в уже запущенную JVM через agentmain(). Проверяет, что процесс —
 * клиент Minecraft, определяет окружение (Fabric / Mixin / Vanta Skins),
 * и делает безопасную попытку добавить мод в текущий процесс.
 *
 * Результат работы пишется в JSON-файл, который читает VantaLoader.py.
 */
public final class VantaAgent {

    public static void agentmain(String args, Instrumentation inst) {
        String resultFile = "";
        String modJar = "";
        if (args != null) {
            String[] parts = args.split("\\|", -1);
            if (parts.length > 0) resultFile = parts[0];
            if (parts.length > 1) modJar = parts[1];
        }

        Map<String, String> r = new LinkedHashMap<>();
        r.put("ok", "false");
        r.put("minecraft", "false");
        r.put("fabric", "false");
        r.put("modLoaded", "false");
        r.put("mixin", "false");

        try {
            Class<?> mc = null;
            Class<?> fabric = null;
            Class<?> vanta = null;
            Class<?> mixin = null;
            String mcVersion = "";

            for (Class<?> c : inst.getAllLoadedClasses()) {
                String n = c.getName();
                if (mc == null && n.equals("net.minecraft.client.MinecraftClient")) mc = c;
                else if (fabric == null && n.startsWith("net.fabricmc.loader.impl.FabricLoaderImpl")) fabric = c;
                else if (vanta == null && n.equals("vanta.skins.VantaSkins")) vanta = c;
                else if (mixin == null && n.equals("org.spongepowered.asm.mixin.MixinBootstrap")) mixin = c;
            }

            r.put("minecraft", mc != null ? "true" : "false");
            r.put("fabric", fabric != null ? "true" : "false");
            r.put("modLoaded", vanta != null ? "true" : "false");
            r.put("mixin", mixin != null ? "true" : "false");

            if (mc == null) {
                r.put("error", "Процесс не является клиентом Minecraft — подключение отменено.");
                write(resultFile, r);
                return;
            }

            try {
                Class<?> shared = Class.forName("net.minecraft.SharedConstants", false, mc.getClassLoader());
                Method getVersion = shared.getMethod("getGameVersion");
                Object v = getVersion.invoke(null);
                if (v != null) mcVersion = String.valueOf(v);
            } catch (Throwable ignored) {
            }
            r.put("mcVersion", mcVersion);

            if (vanta != null) {
                r.put("ok", "true");
                r.put("message", "Vanta Skins уже загружен в этот процесс.");
                write(resultFile, r);
                return;
            }

            if (fabric == null) {
                r.put("error", "Minecraft запущен без Fabric — мод не может быть подключён на ходу. "
                        + "Запусти игру через лаунчер Vanta (Fabric) и повтори.");
                write(resultFile, r);
                return;
            }

            // Fabric есть: пробуем добавить jar мода в classloader Fabric и поднять Mixin.
            boolean added = false;
            boolean mixinInit = false;
            String error = "";

            ClassLoader cl = mc.getClassLoader();
            if (!modJar.isEmpty() && Files.exists(Paths.get(modJar)) && cl instanceof URLClassLoader) {
                try {
                    Method addURL = URLClassLoader.class.getDeclaredMethod("addURL", URL.class);
                    addURL.setAccessible(true);
                    addURL.invoke(cl, Paths.get(modJar).toUri().toURL());
                    added = true;
                } catch (Throwable t) {
                    error = "classloader: " + t;
                }
            }

            try {
                Class<?> boot = Class.forName("org.spongepowered.asm.mixin.MixinBootstrap", true, cl);
                boot.getMethod("init").invoke(null);
                Class<?> mixins = Class.forName("org.spongepowered.asm.mixin.Mixins", true, cl);
                mixins.getMethod("addConfiguration", String.class).invoke(null, "vanta_skins.mixins.json");
                mixinInit = true;
            } catch (Throwable t) {
                if (error.isEmpty()) error = "mixin: " + t;
            }

            r.put("added", added ? "true" : "false");
            r.put("mixinInit", mixinInit ? "true" : "false");

            if (added && mixinInit) {
                r.put("ok", "true");
                r.put("message", "Мод добавлен в текущий процесс. Если часть функций не работает — "
                        + "перезапусти игру через лаунчер Vanta.");
            } else {
                r.put("error", "Не удалось подключить мод на ходу"
                        + (error.isEmpty() ? "" : " (" + error + ")")
                        + ". Запусти игру через лаунчер Vanta — мод подключится при старте.");
            }
        } catch (Throwable t) {
            r.put("error", "Ошибка агента: " + t);
        }

        write(resultFile, r);
    }

    private static void write(String resultFile, Map<String, String> values) {
        if (resultFile == null || resultFile.isEmpty()) return;
        StringBuilder sb = new StringBuilder("{");
        boolean first = true;
        for (Map.Entry<String, String> e : values.entrySet()) {
            if (!first) sb.append(',');
            first = false;
            sb.append('"').append(esc(e.getKey())).append("\":\"").append(esc(e.getValue())).append('"');
        }
        sb.append('}');
        try {
            Path p = Paths.get(resultFile);
            if (p.getParent() != null) Files.createDirectories(p.getParent());
            Files.write(p, sb.toString().getBytes(StandardCharsets.UTF_8));
        } catch (IOException ignored) {
        }
    }

    private static String esc(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", " ").replace("\r", " ");
    }
}
