import fs from "fs";
import path from "path";
import type { ContractInfo } from "../types";

const OUTPUT_DIR = path.resolve(__dirname, "../../output");

export function saveCatalog(info: ContractInfo): string {
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  const filename = `${info.address.toLowerCase()}.json`;
  const filepath = path.join(OUTPUT_DIR, filename);

  const payload = {
    address: info.address,
    isProxy: info.isProxy,
    implementationAddress: info.implementationAddress,
    resolvedAddress: info.resolvedAddress,
    totalEvents: info.events.length,
    events: info.events.map((e) => ({
      name: e.name,
      signature: e.signature,
      topicHash: e.topicHash,
      params: e.params,
    })),
  };

  fs.writeFileSync(filepath, JSON.stringify(payload, null, 2));
  return filepath;
}
