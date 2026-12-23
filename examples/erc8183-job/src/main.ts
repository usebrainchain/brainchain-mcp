import { BaseError } from "viem";

import { revertName } from "./chain.ts";
import { run } from "./cli.ts";

run(process.argv.slice(2), process.env).catch((error: unknown) => {
  const refused = revertName(error);
  console.error(refused ? `The contract refused this: ${refused}.` : error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
