import { z } from "zod";

const mail = z.object({
  event: z.literal("mail"),
  senders: z.array(z.email()).min(1),
});

const calendar = z.object({ event: z.literal("calendar") });

export const routineTriggerSchema = z.discriminatedUnion("event", [mail, calendar]);
export type RoutineTrigger = z.infer<typeof routineTriggerSchema>;

export function describeRoutineTrigger(trigger: RoutineTrigger): string {
  return trigger.event === "mail" ? `incoming mail from ${trigger.senders.join(", ")}` : "calendar changes";
}

export function matchesMailSender(senders: readonly string[], from: string): boolean {
  const header = from.trim().replace(/(?:\s*\((?:[^()\\\r\n]|\\[^\r\n])*\))+$/u, "").trim();
  const address = (header.match(/^(?:"(?:[^"\\\r\n]|\\.)*"|[^<>;@\r\n"]*)\s*<([^<>]+)>$/u)?.[1] ?? header)
    .trim()
    .toLowerCase();
  return senders.some((sender) => sender.toLowerCase() === address);
}
