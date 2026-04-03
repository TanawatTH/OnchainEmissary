import { getAddress } from "viem";
import { getClient } from "../provider";

export async function isContract(address: string): Promise<boolean> {
  const client = getClient();
  const code = await client.getCode({ address: getAddress(address) });

  // EOAs return "0x" or undefined
  return !!code && code !== "0x";
}
