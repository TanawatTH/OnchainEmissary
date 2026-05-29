import { getAddress, type Hex } from "viem";
import { getClient } from "../provider";
import { isContract } from "./detector";

// well-known storage slots for proxy patterns
const PROXY_SLOTS = {
  // EIP-1967 implementation slot: bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1)
  EIP_1967:
    "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as Hex,

  // EIP-1967 beacon slot: bytes32(uint256(keccak256("eip1967.proxy.beacon")) - 1)
  EIP_1967_BEACON:
    "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50" as Hex,

  // EIP-1822 (UUPS) proxiable slot: keccak256("PROXIABLE")
  EIP_1822:
    "0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7" as Hex,

  // OpenZeppelin's older pattern (used before EIP-1967 was standardized)
  OZ_LEGACY:
    "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3" as Hex,
};

async function readAddressFromSlot(
  contractAddress: string,
  slot: Hex
): Promise<string | null> {
  const client = getClient();
  const raw = await client.getStorageAt({
    address: getAddress(contractAddress),
    slot,
  });

  if (!raw || raw.length !== 66 || raw === "0x" + "0".repeat(64)) {
    return null;
  }

  const addr = "0x" + raw.slice(26);

  // sanity check: make sure it's not the zero address
  if (addr === "0x" + "0".repeat(40)) {
    return null;
  }

  return getAddress(addr);
}

// beacon proxies store the beacon, not the impl — need to call implementation()
async function resolveBeacon(beaconAddress: string): Promise<string | null> {
  const client = getClient();
  try {
    const result = await client.readContract({
      address: getAddress(beaconAddress) as `0x${string}`,
      abi: [
        {
          name: "implementation",
          type: "function",
          stateMutability: "view",
          inputs: [],
          outputs: [{ name: "", type: "address" }],
        },
      ],
      functionName: "implementation",
    });
    return result as string;
  } catch {
    return null;
  }
}

export interface ProxyResult {
  isProxy: boolean;
  implementationAddress: string | null;
  proxyType: string | null;
  // M4-D/E + N-6: split definitive failures from transient ones.
  //  - implWarning: we successfully checked and the impl slot points at a
  //    non-contract (caller should refuse — retrying won't help).
  //  - implError: we couldn't check (RPC timeout, etc) — caller should
  //    treat as a transient upstream failure (503) so retry is sensible.
  implWarning?: string;
  implError?: string;
}

async function finalize(
  isProxyResult: true,
  impl: string,
  proxyType: string
): Promise<ProxyResult> {
  let implWarning: string | undefined;
  let implError: string | undefined;
  try {
    const ok = await isContract(impl);
    if (!ok) {
      implWarning = `Proxy ${proxyType} implementation slot points at ${impl}, which is NOT a deployed contract. Logs and ABI fetch will fail.`;
    }
  } catch (err) {
    implError = `Could not verify implementation ${impl} is a contract: ${(err as Error).message}`;
  }
  return {
    isProxy: true,
    implementationAddress: impl,
    proxyType,
    implWarning,
    implError,
  };
}

// check slots in order of likelihood — EIP-1967 first since it's most common
export async function resolveProxy(address: string): Promise<ProxyResult> {
  // EIP-1967 implementation (most common by far)
  const eip1967Impl = await readAddressFromSlot(address, PROXY_SLOTS.EIP_1967);
  if (eip1967Impl) {
    return finalize(true, eip1967Impl, "EIP-1967");
  }

  // EIP-1967 beacon
  const beacon = await readAddressFromSlot(
    address,
    PROXY_SLOTS.EIP_1967_BEACON
  );
  if (beacon) {
    const impl = await resolveBeacon(beacon);
    if (impl) {
      return finalize(true, impl, "EIP-1967 Beacon");
    }
  }

  // EIP-1822 / UUPS
  const eip1822Impl = await readAddressFromSlot(address, PROXY_SLOTS.EIP_1822);
  if (eip1822Impl) {
    return finalize(true, eip1822Impl, "EIP-1822 (UUPS)");
  }

  // OZ legacy
  const ozImpl = await readAddressFromSlot(address, PROXY_SLOTS.OZ_LEGACY);
  if (ozImpl) {
    return finalize(true, ozImpl, "OpenZeppelin (legacy)");
  }

  return { isProxy: false, implementationAddress: null, proxyType: null };
}
