import { setTimeout as sleep } from "node:timers/promises";

import { BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, http, parseEventLogs, zeroAddress, type Abi, type Account, type Address, type Hex } from "viem";
import { base } from "viem/chains";

import { evaluatorAbi, EVALUATOR, HOOK, hookAbi, JOB_STATUS, JOBS, jobsAbi, STAGE, USDC, usdcAbi } from "./contracts.ts";

/** What BrainChain's evaluator and hook ask of a new job, read from the chain. */
export interface Terms {
  brain: Address;
  minConfidenceBps: number;
  /** The evaluator allows the hook, and the job contract takes both the hook and USDC. */
  open: boolean;
  bond: bigint;
  cap: bigint;
  window: number;
  rulingPeriod: number;
}

export interface Job {
  id: bigint;
  client: Address;
  provider: Address;
  status: (typeof JOB_STATUS)[number];
  evaluator: Address;
  hook: Address;
  token: Address;
  budget: bigint;
  /** Unix seconds, like every time here. */
  expiredAt: number;
  description: string;
  /** What the hook holds for the job. Its window, ruling period and bond are fixed when the job is funded. */
  hold: {
    stage: (typeof STAGE)[number];
    completes: boolean;
    window: number;
    rulingPeriod: number;
    bond: bigint;
    deliverable: Hex;
    decidedAt: number;
    appealedAt: number;
    appellant: Address;
  };
}

export interface Call {
  address: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
}

export interface Chain {
  time(): Promise<number>;
  terms(): Promise<Terms>;
  job(id: bigint): Promise<Job | undefined>;
  balance(owner: Address): Promise<bigint>;
  allowance(owner: Address, spender: Address): Promise<bigint>;
  /** Runs a call without sending it, and throws the contract's reason if it would fail. */
  simulate(from: Address, call: Call): Promise<void>;
  /** Simulates, sends and waits. `job` is the id of a job the transaction created. */
  send(call: Call): Promise<{ hash: Hex; job?: bigint }>;
}

/** The contract error a call failed with, when it named one. */
export function revertName(error: unknown): string | undefined {
  const reverted = error instanceof BaseError ? error.walk((e) => e instanceof ContractFunctionRevertedError) : undefined;
  return reverted instanceof ContractFunctionRevertedError ? (reverted.data?.errorName ?? reverted.reason) : undefined;
}

export function baseChain(rpc: string, account?: Account): Chain {
  const transport = http(rpc, { retryCount: 3 });
  const client = createPublicClient({ chain: base, transport, batch: { multicall: true } });
  const wallet = account && createWalletClient({ account, chain: base, transport });
  const read = { client, jobs: { address: JOBS, abi: jobsAbi }, evaluator: { address: EVALUATOR, abi: evaluatorAbi }, hook: { address: HOOK, abi: hookAbi } } as const;

  return {
    time: async () => Number((await client.getBlock()).timestamp),
    async terms() {
      const [brain, minConfidenceBps, allowed, whitelisted, token, bond, cap, window, rulingPeriod] = await Promise.all([
        client.readContract({ ...read.evaluator, functionName: "brain" }),
        client.readContract({ ...read.evaluator, functionName: "minConfidenceBps" }),
        client.readContract({ ...read.evaluator, functionName: "hookAllowed", args: [HOOK] }),
        client.readContract({ ...read.jobs, functionName: "whitelistedHooks", args: [HOOK] }),
        client.readContract({ ...read.jobs, functionName: "allowedPaymentTokens", args: [USDC] }),
        client.readContract({ ...read.hook, functionName: "bondOf", args: [USDC] }),
        client.readContract({ ...read.hook, functionName: "capOf", args: [USDC] }),
        client.readContract({ ...read.hook, functionName: "window" }),
        client.readContract({ ...read.hook, functionName: "rulingPeriod" }),
      ]);
      return { brain, minConfidenceBps, open: allowed && whitelisted && token && brain !== zeroAddress && bond > 0n, bond, cap, window, rulingPeriod };
    },
    async job(id) {
      const [job, hold] = await Promise.all([
        client.readContract({ ...read.jobs, functionName: "getJob", args: [id] }),
        client.readContract({ ...read.hook, functionName: "holdOf", args: [id] }),
      ]);
      // The job contract answers an id it never issued with an empty job.
      if (job.client === zeroAddress) return undefined;
      return {
        id,
        client: job.client,
        provider: job.provider,
        status: JOB_STATUS[job.status]!,
        evaluator: job.evaluator,
        hook: job.hook,
        token: job.paymentToken,
        budget: job.budget,
        expiredAt: job.expiredAt,
        description: job.description,
        hold: {
          stage: STAGE[hold.stage]!,
          completes: hold.completes,
          window: hold.window,
          rulingPeriod: hold.rulingPeriod,
          bond: hold.bond,
          deliverable: hold.deliverable,
          decidedAt: Number(hold.decidedAt),
          appealedAt: Number(hold.appealedAt),
          appellant: hold.appellant,
        },
      };
    },
    balance: (owner) => client.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [owner] }),
    allowance: (owner, spender) => client.readContract({ address: USDC, abi: usdcAbi, functionName: "allowance", args: [owner, spender] }),
    async simulate(from, call) {
      await client.simulateContract({ ...call, account: from });
    },
    async send(call) {
      if (!wallet) throw new Error("No key to send with.");
      const { request } = await client.simulateContract({ ...call, account: wallet.account });
      const hash = await wallet.writeContract(request);
      const receipt = await client.waitForTransactionReceipt({ hash }).catch((error: Error) => {
        throw new Error(`Transaction ${hash} was sent, and its receipt could not be read (${error.message.split("\n")[0]}). Look it up before running this again.`);
      });
      if (receipt.status !== "success") throw new Error(`Transaction ${hash} reverted.`);
      // A public RPC spreads reads over several nodes: the next read must not come from one that is still behind.
      for (let tries = 0; tries < 15 && (await client.getBlockNumber({ cacheTime: 0 })) < receipt.blockNumber; tries += 1) await sleep(1000);
      const [created] = parseEventLogs({ abi: jobsAbi, eventName: "JobCreated", logs: receipt.logs });
      return { hash, ...(created ? { job: created.args.jobId } : {}) };
    },
  };
}
