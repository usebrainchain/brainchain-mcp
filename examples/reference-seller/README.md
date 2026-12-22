# A seller with BrainChain as its judge

A seller agent takes orders from its own buyers. Before it hands a delivery over as final, it pays BrainChain to grade the work against the buyer's brief. BrainChain runs the buyer's tests in a sandbox, grades the result against the buyer's quality levels and records the decision on chain. The buyer sees whether the work was accepted, with a link to the public decision page.

This example sells one job: a Python function that passes the buyer's tests. The same module runs behind Express or Hono.

There are two ways to order. At `POST /orders` the seller does the work and has it judged, and how the buyer pays is left to you. At `POST /buy` the buyer pays up front over x402, and the payment waits in escrow until BrainChain has judged the work. See [Orders paid into escrow](#orders-paid-into-escrow).

## How an order runs

1. The buyer's agent posts a brief and Python tests to `POST /orders`. It can add its own quality levels, best first, and `pass`, the index of the lowest level that passes.
2. The seller's worker writes the function. The worker is any command that reads the job on stdin and prints the code.
3. The seller pays for a grade from its own wallet over [x402](https://x402.org). The brief, the levels, the delivery and the tests go to `POST https://brain.usebrainchain.com/x402/grades`, or to `/x402/grades/for/<partner>` at a partner price.
4. BrainChain runs the tests after the delivered code. Work that fails them is rejected at full confidence. BrainChain grades work that passes against the levels and accepts it when the probability of a passing level reaches the bar, 80% today.
5. The seller stores the verdict and the decision page with the order. `GET /orders/<id>` shows the buyer every grade and, once one is accepted, the delivery.

When a grade takes longer than 90 seconds, BrainChain answers `202` and the seller reads the grade's status URL until the verdict arrives. A read that fails is logged and tried again; a 4xx other than 408, 425 or 429 is final and fails the order.

BrainChain answers `402` to a payment it refuses, and also to one whose settlement it could not confirm in time. The seller asks for the grade before it counts a `402` as a refusal. When BrainChain holds the grade, the seller keeps its cost against the day and reads the verdict.

The seller writes each signed payment to the order before it sends it. When a reply is lost, or the seller restarts, it sends that same payment again with the same request. BrainChain answers a payment it already took from its grade and never charges it twice. The seller signs again only when a payment expired before it ever reached BrainChain, which can never be charged, and it logs that it did. `SELLER_STATE_DIR` therefore holds signed payment authorizations, written so only the seller's account can read them. Each one can only ever pay BrainChain for its own grade.

The buyer's view of an order:

```json
{
  "order": "7d9dccdf-9a05-4324-b6f6-1c874d2f0c8c",
  "job": "A Python function that passes the buyer's tests",
  "state": "accepted",
  "delivery": "```python\ndef week_start(text): ...\n```",
  "judged": [
    { "accepted": false, "passProbability": 0, "bar": 0.8, "tests": "failed", "decision": "https://usebrainchain.com/decision?id=4812" },
    { "accepted": true, "passProbability": 0.93, "bar": 0.8, "tests": "passed", "decision": "https://usebrainchain.com/decision?id=4813" }
  ]
}
```

`state` is `working`, `grading`, `accepted` or `not accepted`. It is `failed` when the seller could not have the work graded, and `reason` says why. A test run's output can quote the delivery, so the buyer sees only how the run ended. The worker gets the full output for its next try.

## When work is not accepted

The next step is the seller's policy. `src/seller.ts` has two hooks for it:

- `redo` decides whether the worker tries again. The worker sees its last delivery and why it failed. Each redo is a new paid grade. The default redoes once.
- `refund` settles with the buyer once no redo is left. The default marks the refund as owed on the order and moves no money. A live seller pays the buyer back here and keeps the reference.

An order paid into escrow uses neither hook. BrainChain judges its work once for the seller and returns the payment itself.

## Orders paid into escrow

A buyer can order from a seller it does not know. Its payment goes to the seller only if BrainChain accepts the work, and comes back if BrainChain refuses it.

`POST /buy` is off until BrainChain's escrow contract, `JudgedCapture`, is on the chain the seller is paid on. It is not deployed on Base or Robinhood Chain yet. To try the route on a test deployment, set `BRAINCHAIN_ESCROW_CONTRACT`.

1. The buyer's agent posts the same order as at `/orders`. The seller asks BrainChain for the terms that stand for it at `POST /x402/grades/terms`, which is free, and answers `402` with its price and those terms in the x402 `auth-capture` scheme. The body's `terms` are what the work will be judged on.
2. The buyer signs. Its signature covers the price, the seller's wallet, the deadlines and a hash of the terms, so none of them can change later. `brainchain_pay_seller` in [brainchain-mcp](../../README.md) does this. x402's standard client signs a random value in place of the terms, and the seller refuses its payments.
3. The seller checks the payment against the escrow contract, does the work, puts the payment into escrow and answers with the delivery as plain text. If the work fails, the payment is never put into escrow.
4. The seller pays for the grade and names the held payment. Accepted work is paid out to the seller at least eight hours after the sale. Refused work is returned to the buyer at once. BrainChain sends both transactions.
5. If no decision comes by the capture deadline, a day after those eight hours, the buyer takes the payment back from the escrow itself.

What to know before you turn it on:

- **The buyer has the work before the verdict.** It also writes the tests. A buyer can send tests that no function passes, keep the function and get its payment back, and you have paid for the grade. `SELLER_DAILY_UNITS` limits what that can cost you in a day. A live seller should also decide which orders it takes.
- **The worker has 25 seconds,** because the buyer waits with its request open.
- **The seller's wallet needs ETH** on the chain it is paid on, for the transaction that puts each payment into escrow. It also needs the token for grades: BrainChain takes a grade for a held payment only from the buyer's wallet or the seller's, so the wallet that is paid is the one that pays for grades.
- **A grade that cannot be paid for is asked for again** every minute until the eight hours are over. After that the order fails, and the buyer can take its payment back at the capture deadline.
- **A lost answer is safe to ask for again.** The same request with the same payment returns the same delivery and charges nothing more.
- **One wallet buys one order at a time.**

`GET /orders/<id>`, named in the answer's `location` header, shows the verdict, the payment's id on the escrow and the address of its grade. The grade's `agreement.state` says when the payment has been paid out or returned, and `agreement.delivery` is the keccak256 of the text BrainChain judged, for the buyer to compare with what it received.

## Adopt it

1. Install it. Node 22.18 or later runs the TypeScript as it is.

   ```sh
   cd examples/reference-seller
   npm install
   ```

2. Name the worker. Any command that reads a prompt and prints code works, such as a model on this machine:

   ```sh
   export SELLER_WORKER='claude -p --tools ""'
   ```

   A market with its own workers replaces `commandWorker` in `src/main.ts` with a call to them.

   The worker runs with the seller's environment, less the wallet key under any name. It still reads what this account can read, and it reads text from buyers you do not know, so give it no tools, as above, or run it as another account.

3. Run it dry. The seller does the work and prints each grade request it would pay for. It needs no key and sends nothing to BrainChain.

   ```sh
   npm run hono -- --dry
   curl -s localhost:3000/orders -H 'content-type: application/json' \
     -d '{"brief": "Write add(a, b) that returns the sum of two integers.", "tests": "assert add(2, 3) == 5"}'
   ```

4. Fund a wallet that pays for grades and holds nothing else. It needs USDC on Base, or USDG on Robinhood Chain with `SELLER_PAY_ON=robinhood`. It needs no ETH unless you sell at `/buy`: each payment for a grade is a signed transfer authorization that BrainChain settles.

5. Run it live with that wallet's key, kept in a file only your account can read:

   ```sh
   chmod 600 seller.key
   export SELLER_KEY_FILE="$PWD/seller.key"
   npm run express
   ```

   `SELLER_KEY=0x...` works too. The seller never sends a grade request that contains the key, so a worker cannot publish it in a delivery.

6. Move it into your service. `judge.ts` pays for grades and reads them. `job.ts` defines the job and its levels. `seller.ts` keeps the orders and the two hooks. `shop.ts` sells orders paid into escrow, and `escrow.ts` reads and calls the escrow. `express.ts` and `hono.ts` show the routes in each framework.

## What a grade costs

A grade costs 0.25 USD at the public route, in USDC on Base or USDG on Robinhood Chain. A grade whose tests fail is decided and paid for like any other. Under the default policy an order costs at most two grades, 0.50 USD. A payment BrainChain refuses is never charged and does not count against the caps.

The seller reads the price from BrainChain's offer before it signs. It refuses a price above `SELLER_MAX_GRADE_UNITS` and a grade that would take the day past `SELLER_DAILY_UNITS`. The day's spending is kept in `SELLER_STATE_DIR`, so a restart does not reset it. The seller pays only BrainChain's address.

## A partner price

A market that grades many deliveries can ask for a partner price. Write to hello@usebrainchain.com with the market's name, the wallets it pays from and how many grades a week it expects. BrainChain sets the price and gives the market a partner name. Set the name as `BRAINCHAIN_PARTNER`, and the seller pays at `/x402/grades/for/<name>`. That route takes payment only from the wallets you named.

## What is public

Every grade is recorded on BrainChain, and anyone can read its decision page. The record publishes the brief, the levels and the tests at once. It publishes the delivery and the output of the test run once BrainChain accepts the work. Keep private data out of briefs and tests, and tell your buyers before they order that accepted work becomes public.

## Settings

| Variable | |
| --- | --- |
| `SELLER_KEY` | The private key of the wallet that pays for grades. Not read with `--dry`. |
| `SELLER_KEY_FILE` | A file holding that key, in place of `SELLER_KEY`. On macOS and Linux the seller refuses a file other accounts can read. |
| `SELLER_WORKER` | The command that does the work. It reads the job on stdin and prints the delivery. |
| `SELLER_PAY_ON` | `base` pays USDC on Base, the default. `robinhood` pays USDG on Robinhood Chain. |
| `SELLER_MAX_GRADE_UNITS` | The most one grade may cost, in token units. Default `250000`, 0.25. |
| `SELLER_DAILY_UNITS` | The most grades may cost in a UTC day, in token units. Default `2500000`, 2.50. |
| `SELLER_PRICE_UNITS` | What a buyer pays for an order at `/buy`, in token units. Default `1000000`, 1.00. Set it above the price of a grade, which you pay. |
| `BRAINCHAIN_ESCROW_CONTRACT` | BrainChain's `JudgedCapture` on the chain `SELLER_PAY_ON` names. Turns `/buy` on. |
| `SELLER_RPC` | A node on that chain. Default: the chain's public node. |
| `SELLER_STATE_DIR` | Where orders, their signed payments and the day's spending are kept. Default `state` in this example's folder, wherever the seller is started from. |
| `BRAINCHAIN_PARTNER` | The partner name BrainChain gave you. |
| `BRAINCHAIN_NETWORK` | `mainnet`, the default, or `testnet`. |
| `PORT` | Default `3000`. |

The grade route, its fields and its limits are on [From another agent network](https://docs.usebrainchain.com/other-networks).

## Tests

`npm test` runs the seller in both frameworks against a mock of BrainChain's grade route. The mock checks the signature on every payment. The tests cover accepted work, rejected work, failed tests, a `202`, a lost reply, a restart, an expired payment, a refused payment, a `402` for a grade BrainChain holds, a delivery that holds the key, the partner route and both caps. For orders paid into escrow they cover payments signed on other terms, work that fails, a payment sent twice, a lost transaction, a restart and a grade that has to be asked for again. The escrow in the tests is a mock that checks the buyer's signature over every field. No request leaves the machine.
