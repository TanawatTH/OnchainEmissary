import { config } from "../config";
import type { ArbiscanAbiResponse } from "../types";

const MAX_RETRIES = 3;

export async function fetchAbi(address: string): Promise<any[]> {
  const url = new URL(config.arbiscanBaseUrl);
  url.searchParams.set("chainid", config.arbiscanChainId);
  url.searchParams.set("module", "contract");
  url.searchParams.set("action", "getabi");
  url.searchParams.set("address", address);
  url.searchParams.set("apikey", config.arbiscanApiKey);

  let lastError: Error | null = null;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, Math.pow(2, attempt) * 500));
    }

    const res = await fetch(url.toString());

    // M4-B: retry on 5xx (transient upstream issues) AND on 429 (rate-limited).
    // 4xx other than 429 are caller errors — fail fast.
    if (res.status === 429 || res.status >= 500) {
      lastError = new Error(`Arbiscan transient error ${res.status}`);
      continue;
    }

    if (!res.ok) {
      throw new Error(`Arbiscan request failed with status ${res.status}`);
    }

    const data = (await res.json()) as ArbiscanAbiResponse;

    if (data.status !== "1" || data.message === "NOTOK") {
      throw new Error(
        `Could not fetch ABI for ${address}: ${data.result}`
      );
    }

    // M4-A: surface a clear error when Arbiscan returns something that isn't
    // valid JSON in the result field (rare but happens during partial outages
    // or when an HTML error page leaks through the API).
    try {
      return JSON.parse(data.result);
    } catch {
      throw new Error(
        `Arbiscan returned malformed ABI for ${address}`
      );
    }
  }

  throw lastError || new Error("Arbiscan fetch failed after retries");
}
