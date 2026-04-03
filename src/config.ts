import dotenv from "dotenv";
import path from "path";

dotenv.config({ path: path.resolve(__dirname, "../.env") });

export const config = {
  arbiscanApiKey: process.env.ARBISCAN_API_KEY || "",
  rpcUrl: process.env.ARB_RPC_URL || "https://arb1.arbitrum.io/rpc",

  // etherscan V2 unified API (V1 is deprecated)
  arbiscanBaseUrl: "https://api.etherscan.io/v2/api",
  arbiscanChainId: "42161",
} as const;

export function validateConfig(): void {
  if (!config.arbiscanApiKey) {
    throw new Error(
      "Missing ARBISCAN_API_KEY. Copy .env.example to .env and fill it in."
    );
  }
}
