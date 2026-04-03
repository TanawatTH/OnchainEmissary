import { getAddress } from "viem";
import chalk from "chalk";
import { validateConfig } from "./config";
import { isContract } from "./contract/detector";
import { resolveProxy } from "./contract/proxy";
import { fetchAbi } from "./contract/abi";
import { extractEvents } from "./events/parser";
import { saveCatalog } from "./events/catalog";
import type { ContractInfo } from "./types";

async function run() {
  const address = process.argv[2];

  if (!address) {
    console.error("Usage: npm run catalog -- <contract_address>");
    process.exit(1);
  }

  // make sure the address is valid before we do anything
  let checksummed: string;
  try {
    checksummed = getAddress(address);
  } catch {
    console.error(chalk.red(`Invalid address: ${address}`));
    process.exit(1);
  }

  validateConfig();

  console.log(chalk.cyan(`\nAnalyzing ${checksummed} on Arbitrum...\n`));

  const contractCheck = await isContract(checksummed);
  if (!contractCheck) {
    console.error(
      chalk.red("Address is not a smart contract (no bytecode found).")
    );
    process.exit(1);
  }
  console.log(chalk.green("  Contract detected."));

  const proxyResult = await resolveProxy(checksummed);
  let targetAddress = checksummed;

  if (proxyResult.isProxy && proxyResult.implementationAddress) {
    console.log(
      chalk.yellow(
        `  Proxy detected (${proxyResult.proxyType}) -> implementation: ${proxyResult.implementationAddress}`
      )
    );
    targetAddress = proxyResult.implementationAddress;
  } else {
    console.log(chalk.green("  Not a proxy, reading ABI directly."));
  }

  console.log(chalk.cyan(`  Fetching ABI for ${targetAddress}...`));
  let abi: any[];
  try {
    abi = await fetchAbi(targetAddress);
  } catch (err: any) {
    console.error(chalk.red(`  Failed to fetch ABI: ${err.message}`));
    process.exit(1);
  }

  const events = extractEvents(abi);

  if (events.length === 0) {
    console.log(chalk.yellow("\n  No events found in this contract's ABI."));
  } else {
    console.log(chalk.green(`\n  Found ${events.length} event(s):\n`));

    for (const evt of events) {
      console.log(chalk.white(`    ${evt.signature}`));
      console.log(chalk.gray(`      topic0: ${evt.topicHash}`));

      const indexed = evt.params.filter((p) => p.indexed);
      const unindexed = evt.params.filter((p) => !p.indexed);

      if (indexed.length > 0) {
        console.log(
          chalk.gray(
            `      indexed: ${indexed.map((p) => `${p.type} ${p.name}`).join(", ")}`
          )
        );
      }
      if (unindexed.length > 0) {
        console.log(
          chalk.gray(
            `      data:    ${unindexed.map((p) => `${p.type} ${p.name}`).join(", ")}`
          )
        );
      }
      console.log();
    }
  }

  const info: ContractInfo = {
    address: checksummed,
    isProxy: proxyResult.isProxy,
    implementationAddress: proxyResult.implementationAddress,
    resolvedAddress: targetAddress,
    events,
  };

  const outputPath = saveCatalog(info);
  console.log(chalk.cyan(`Catalog saved to ${outputPath}\n`));
}

run().catch((err) => {
  console.error(chalk.red("Unexpected error:"), err);
  process.exit(1);
});
