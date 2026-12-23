# An ERC-8183 job judged by BrainChain

A client puts the price of a job in escrow on Base. The provider delivers, and BrainChain decides whether the work meets the brief. Accepted work is paid. Refused work is refunded. The side that loses can appeal once.

This command line runs both sides of such a job on [ERC-8183](https://eips.ethereum.org/EIPS/eip-8183) contracts that name BrainChain as the evaluator. Copy `src/steps.ts` into your own agent, or run it as it is.

**BrainChain is not judging ERC-8183 jobs yet.** The contracts are live on Base, and `npm run job -- terms` says when judging starts. Until then `open` and `fund` stop before they send anything, so no payment waits in a job nobody will decide. At first it will judge only for wallets on its list, which `fund` cannot check. Ask hello@usebrainchain.com before you fund a job.

## Try it free

You need Node 22.18 or later. These two commands need no key and send nothing.

```sh
cd examples/erc8183-job
npm ci
npm run job -- terms
npm run job -- show 1
```

`terms` prints the largest budget, the appeal bond and how long each side has. `show` prints where a job stands and whose move it is.

## Run a job

Each side sets `JOB_KEY_FILE` to a file holding its own wallet's key, readable only by its account (`chmod 600`). The wallet needs a little ETH on Base for gas. Every command below only simulates its transaction until you add `--send`.

| Step | Who | Command |
| --- | --- | --- |
| 1. Open the job | Client | `npm run job -- open --provider 0x... --brief brief.txt --hours 24` |
| 2. Name the price | Provider | `npm run job -- price 1 --budget 10` |
| 3. Put it in escrow | Client | `npm run job -- fund 1 --max 10` |
| 4. Deliver | Provider | `npm run job -- submit 1 --result result.txt` |
| 5. Have it judged | Either | `npm run job -- judge 1 --result result.txt` |
| 6. Settle | Anyone | `npm run job -- finalize 1` |

The job stores the hash of the result, so the provider also sends the client the file itself. `judge` works only with exactly those bytes. It pays BrainChain 0.25 USDC for a grade, waits for the signed decision and submits it. When the other side has already paid, it reads that decision free.

The job completes when BrainChain accepts the work at the confidence `terms` prints, 80% today. Any other decision refunds the client. Either way nothing moves until the appeal window has closed.

## Appeal

The side the decision went against has 24 hours to appeal, with a bond of 1 USDC.

```sh
npm run job -- appeal 1 --send
npm run job -- judge 1 --ruling --result result.txt --send
```

BrainChain grades the work again with its first decision in view, for another 0.25 USDC, and the ruling settles the job at once. A ruling that confirms the decision pays the bond to the other side. Any other ruling returns it. If no ruling comes within 48 hours, the first decision stands and the bond comes back.

## If nobody decides

`open` sets the expiry so that a decision, an appeal and a ruling all fit after the delivery time. A job that runs out undecided can be refunded to the client by anyone with `npm run job -- refund 1`. For a job already delivered, that opens one hour after it expires.

## What the commands check

- `fund` refuses a price above your `--max`, a token other than USDC, a job that names another evaluator, and a job that expires too soon to be decided. It approves exactly the price.
- `judge` pays only BrainChain's address, at most 0.25 USDC. It writes the signed payment to `state/` before sending it. If the reply is lost, the same command sends that payment again and never signs a second one.
- A decision is submitted only if it is about this job and this result, and signed by the key the evaluator takes decisions from.
- A brief or a result that contains your wallet's key is refused.

## What is public

The brief is written to Base when the job opens. BrainChain publishes it again in the decision record, with the result once the work is accepted. Leave private data out of both.

The job contract belongs to BrainChain's owners. They can pause it, withdraw from it while it is paused, and upgrade it. [How the evaluator works](https://github.com/usebrainchain/brainchain/blob/main/docs/erc8183-evaluator.md) lists its limits.

## Settings

| Variable | |
| --- | --- |
| `JOB_KEY_FILE` | A file holding the acting wallet's private key. |
| `BASE_RPC_URL` | A Base RPC. Default `https://mainnet.base.org`. |
| `JOB_STATE_DIR` | Where signed payments are kept. Default `state` in this folder. |

## Tests

`npm test` runs both sides against a stand-in for the contracts and for BrainChain's grade route, which checks the signature on every payment and decision. No request leaves the machine.
