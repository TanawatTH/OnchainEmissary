import { getAddress } from "viem";

import { validateConfig } from "@m1/config";
import { isContract } from "@m1/contract/detector";
import { resolveProxy } from "@m1/contract/proxy";
import { fetchAbi } from "@m1/contract/abi";
import { extractEvents } from "@m1/events/parser";
import { ok, fail } from "@/lib/api/response";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface DiscoverRequest {
  address?: unknown;
}

export async function POST(req: Request) {
  let body: DiscoverRequest;
  try {
    body = (await req.json()) as DiscoverRequest;
  } catch {
    return fail("Invalid JSON body");
  }

  if (typeof body.address !== "string" || body.address.length === 0) {
    return fail("Missing 'address' in request body");
  }

  let checksummed: string;
  try {
    checksummed = getAddress(body.address);
  } catch {
    return fail(`Invalid address: ${body.address}`);
  }

  try {
    validateConfig();
  } catch (err) {
    return fail((err as Error).message, 500);
  }

  // M4-V: separate try/catches on each RPC-touching call so failures surface
  // as a clear upstream error (502/503) rather than a generic Next 500.
  let hasCode: boolean;
  try {
    hasCode = await isContract(checksummed);
  } catch (err) {
    return fail(
      `Arbitrum RPC error checking contract: ${(err as Error).message}`,
      503
    );
  }
  if (!hasCode) {
    return fail(
      "Address is not a smart contract on Arbitrum (no bytecode found).",
      404
    );
  }

  let proxy;
  try {
    proxy = await resolveProxy(checksummed);
  } catch (err) {
    return fail(
      `Arbitrum RPC error resolving proxy: ${(err as Error).message}`,
      503
    );
  }

  // M4-D/E + N-6: implError = couldn't verify (RPC down) → 503 (retryable).
  //                implWarning = definitively a non-contract → 422 (broken proxy).
  if (proxy.isProxy && proxy.implError) {
    return fail(
      `${proxy.implError} (Retry shortly; this is usually a transient RPC issue.)`,
      503
    );
  }
  if (proxy.isProxy && proxy.implWarning) {
    return fail(
      `${proxy.implWarning} (Proxy at ${checksummed}, type ${proxy.proxyType}, impl ${proxy.implementationAddress}.)`,
      422
    );
  }

  const targetAddress = proxy.implementationAddress ?? checksummed;

  let abi: any[];
  try {
    abi = await fetchAbi(targetAddress);
  } catch (err) {
    // M2-G: surface the resolved impl alongside the error so the user can
    // copy/diagnose the right address even when the ABI fetch failed.
    return new Response(
      JSON.stringify({
        ok: false,
        error: `Failed to fetch verified ABI: ${(err as Error).message}`,
        data: {
          address: checksummed,
          isProxy: proxy.isProxy,
          proxyType: proxy.proxyType,
          implementationAddress: proxy.implementationAddress,
          resolvedAddress: targetAddress,
        },
      }),
      { status: 502, headers: { "content-type": "application/json" } }
    );
  }

  const events = extractEvents(abi);

  return ok({
    address: checksummed,
    isProxy: proxy.isProxy,
    proxyType: proxy.proxyType,
    implementationAddress: proxy.implementationAddress,
    resolvedAddress: targetAddress,
    totalEvents: events.length,
    events,
  });
}
