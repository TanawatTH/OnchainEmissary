import { createPublicClient, http, type PublicClient } from "viem";
import { arbitrum } from "viem/chains";
import { config } from "./config";

let client: PublicClient | null = null;

export function getClient(): PublicClient {
  if (!client) {
    client = createPublicClient({
      chain: arbitrum,
      transport: http(config.rpcUrl),
    });
  }
  return client;
}
