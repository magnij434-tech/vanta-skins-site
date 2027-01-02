# Vanta Skins — Loader / Injector

Отдельный загрузчик мода Vanta Skins для Minecraft Java 1.21.11 (Fabric).

## Из чего состоит

| Файл | Что делает |
| --- | --- |
| `vanta_loader.py` | Интерфейс (tkinter): статусы `WAITING / FOUND / CHECKING / CONNECTING / LOADING / SUCCESS / ERROR`, процесс, PID, версия Java, прогресс, логи. |
| `java/vanta/loader/VantaAttach.java` | Java Attach Helper: `VirtualMachine.attach(pid)` → `loadAgent(...)`. |
| `java/vanta/loader/VantaAgent.java` | Java Agent + Vanta Runtime: `agentmain()` проверяет, что процесс — клиент Minecraft, определяет Fabric / Mixin / Vanta, пытается добавить мод в текущий процесс и пишет JSON-отчёт. |
| `vanta-attach.jar` | Собранный агент + хелпер (Java 21). |
| `build/` | Классы сборки. |

## Как запустить

1. Запусти Minecraft (обычный, Fabric или лаунчер Vanta).
2. Открой `vanta_loader.py` в Python IDLE → F5 (или `python vanta_loader.py`).
3. Войди в аккаунт Vanta Skins с активной подпиской.
4. Нажми **LOAD**.

## Резервный режим

- Если Minecraft запущен через Fabric — агент добавляет мод в работающий процесс.
- Если Minecraft запущен без Fabric, мод не может быть подключён к уже загруженной ванильной JVM
  (Mixin должен примениться до загрузки классов игры). Лоадер сообщает ошибку и автоматически
  перезапускает игру через Fabric с модом (тот же путь, что использовался раньше).
- Сборка агента:

```
javac --release 21 -d build/classes java/vanta/loader/VantaAttach.java java/vanta/loader/VantaAgent.java
jar --create --file vanta-attach.jar --manifest build/MANIFEST.MF -C build/classes .
```

`MANIFEST.MF`:

```
Manifest-Version: 1.0
Main-Class: vanta.loader.VantaAttach
Agent-Class: vanta.loader.VantaAgent
Premain-Class: vanta.loader.VantaAgent
Can-Redefine-Classes: false
Can-Retransform-Classes: false
```

## Что делает агент

1. `agentmain` получает список загруженных классов через `Instrumentation`.
2. Проверяет наличие `net.minecraft.client.MinecraftClient` — если процесс не Minecraft, работа
   отменяется и возвращается ошибка.
3. Определяет версию игры (`net.minecraft.SharedConstants#getGameVersion`).
4. Проверяет Fabric (`net.fabricmc.loader.impl.FabricLoaderImpl`), Mixin (`org.spongepowered.asm.mixin.MixinBootstrap`),
   загруженность Vanta Skins (`vanta.skins.VantaSkins`).
5. Если Fabric есть — добавляет jar мода в `KnotClassLoader` (URLClassLoader) и запускает
   `MixinBootstrap.init()` + `Mixins.addConfiguration("vanta_skins.mixins.json")`.
6. Результат пишет в JSON-файл, который читает Python.

Агент не подключается к посторонним процессам, не обходит защиту JVM и не делает скрытой
загрузки кода: всё проходит через стандартный Java Attach API и `agentmain`.
