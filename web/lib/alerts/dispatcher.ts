import type {
  AlertPayload,
  Channel,
  ChannelSender,
  Destination,
  DeliveryResult,
} from "./types";
import { telegramSender } from "./channels/telegram";
import { discordSender } from "./channels/discord";
import { emailSender } from "./channels/email";
import { xSender } from "./channels/x";

const senders: Record<Channel, ChannelSender> = {
  telegram: telegramSender,
  discord: discordSender,
  email: emailSender,
  x: xSender,
};

export interface ChannelStatus {
  channel: Channel;
  configured: boolean;
  reason: string | null;
}

export function getChannelStatuses(): ChannelStatus[] {
  return (Object.keys(senders) as Channel[]).map((channel) => {
    const sender = senders[channel];
    return {
      channel,
      configured: sender.isConfigured(),
      reason: sender.missingConfigReason?.() ?? null,
    };
  });
}

export async function dispatch(
  destinations: Destination[],
  payload: AlertPayload
): Promise<DeliveryResult[]> {
  // Fan out in parallel; one failing channel never blocks the rest.
  return Promise.all(
    destinations.map(async (dest) => {
      const sender = senders[dest.channel];
      if (!sender) {
        return {
          channel: dest.channel,
          ok: false,
          error: `Unknown channel: ${dest.channel}`,
        };
      }
      if (!sender.isConfigured()) {
        return {
          channel: dest.channel,
          recipient: dest.recipient,
          ok: false,
          error:
            sender.missingConfigReason?.() ?? `${dest.channel} not configured`,
        };
      }
      return sender.send(dest, payload);
    })
  );
}
