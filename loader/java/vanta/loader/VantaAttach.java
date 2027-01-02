package vanta.loader;

import com.sun.tools.attach.VirtualMachine;

import java.io.File;

/**
 * Vanta Attach Helper.
 *
 * Usage: java -cp vanta-attach.jar vanta.loader.VantaAttach <pid> <agentJar> [modJar] [resultFile]
 *
 * Подключается к выбранному процессу JVM через Java Attach API и загружает Vanta Agent.
 * Ничего не делает с посторонними процессами: проверку, что это Minecraft, делает агент.
 */
public final class VantaAttach {

    public static void main(String[] args) {
        if (args.length < 2) {
            System.err.println("usage: VantaAttach <pid> <agentJar> [modJar] [resultFile]");
            System.exit(2);
        }

        String pid = args[0].trim();
        String agentJar = new File(args[1]).getAbsolutePath();
        String modJar = args.length > 2 ? new File(args[2]).getAbsolutePath() : "";
        String resultFile = args.length > 3
                ? new File(args[3]).getAbsolutePath()
                : new File(agentJar + ".result.json").getAbsolutePath();

        try {
            VirtualMachine vm = VirtualMachine.attach(pid);
            try {
                vm.loadAgent(agentJar, resultFile + "|" + modJar);
            } finally {
                try {
                    vm.detach();
                } catch (Exception ignored) {
                }
            }
            System.out.println("ATTACHED");
            System.out.println("RESULT " + resultFile);
        } catch (Throwable t) {
            System.err.println("ATTACH_FAILED " + t);
            System.exit(1);
        }
    }
}
