import { parseAbi } from "viem";

/** The ERC-8183 job contract on Base, BrainChain's evaluator and its appeal hook. docs/erc8183-evaluator.md in usebrainchain/brainchain describes them. */
export const JOBS = "0x81B74E2A0f999C41bCE4C54888A66C8eBBC959e2";
export const EVALUATOR = "0x1706ed5B7acFdC0540b36D85369B0B3A51651B55";
export const HOOK = "0xEc4FD1F96FddC08088Ac997267d6F33925729dA9";
export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const NETWORK = "eip155:8453";

/** The job contract refunds a submitted job this long after it expires. */
export const GRACE = 3600;

export const JOB_STATUS = ["open", "funded", "submitted", "completed", "rejected", "expired"] as const;
export const STAGE = ["none", "funded", "submitted", "decided", "appealed", "settled"] as const;

export const usdcAbi = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

// A revert in the hook reaches the caller through the job contract, so all three contracts share their errors here.
const errors = [
  "error AlreadyAppealed()",
  "error AlreadyDecided()",
  "error AppealClosed()",
  "error BudgetMismatch()",
  "error DecisionUsed()",
  "error EnforcedPause()",
  "error ExpiryTooShort()",
  "error GracePeriodActive()",
  "error HookNotWhitelisted()",
  "error NoTimeToAppeal()",
  "error NotAppealed()",
  "error NotBrain()",
  "error NotDecided()",
  "error NotLosingSide()",
  "error NotReleasable()",
  "error NotSubmitted()",
  "error OverCap()",
  "error RulingClosed()",
  "error RulingOpen()",
  "error SignerNotBrain()",
  "error TermsChanged()",
  "error Unauthorized()",
  "error WindowOpen()",
  "error WrongDeliverable()",
  "error WrongHook()",
  "error WrongStatus()",
] as const;

export const jobsAbi = parseAbi([
  "function getJob(uint256 jobId) view returns ((address client, uint8 status, address provider, uint48 expiredAt, address evaluator, uint48 submittedAt, uint256 budget, address hook, address paymentToken, uint256 providerAgentId, string description, uint256 settledAmount, address payoutReceiver))",
  "function whitelistedHooks(address hook) view returns (bool)",
  "function allowedPaymentTokens(address token) view returns (bool)",
  "function createJob(address provider, address evaluator, uint48 expiredAt, string description, address hook, uint256 providerAgentId) returns (uint256)",
  "function setBudget(uint256 jobId, address token, uint256 amount, bytes optParams)",
  "function fund(uint256 jobId, address expectedToken, uint256 expectedBudget, bytes optParams)",
  "function submit(uint256 jobId, bytes32 deliverable, bytes optParams)",
  "function claimRefund(uint256 jobId)",
  "event JobCreated(uint256 indexed jobId, address indexed client, address indexed provider, address evaluator, uint48 expiredAt, address hook)",
  ...errors,
]);

export const evaluatorAbi = parseAbi([
  "struct Decision { address jobContract; uint256 jobId; bytes32 deliverable; bool appeal; bool accept; uint16 confidenceBps; uint256 logChainId; address decisionLog; uint256 decisionId; }",
  "function brain() view returns (address)",
  "function minConfidenceBps() view returns (uint16)",
  "function hookAllowed(address hook) view returns (bool)",
  "function decide(Decision d, bytes signature)",
  "function finalize(address jobContract, uint256 jobId)",
  ...errors,
]);

export const hookAbi = parseAbi([
  "function bondOf(address token) view returns (uint256)",
  "function capOf(address token) view returns (uint256)",
  "function window() view returns (uint32)",
  "function rulingPeriod() view returns (uint32)",
  "function holdOf(uint256 jobId) view returns ((uint8 stage, bool completes, uint32 window, uint32 rulingPeriod, address token, uint256 bond, bytes32 deliverable, uint64 decidedAt, uint64 appealedAt, address appellant))",
  "function appeal(uint256 jobId)",
  "function releaseBond(uint256 jobId)",
  ...errors,
]);

export const DECISION_TYPES = {
  Decision: [
    { name: "jobContract", type: "address" },
    { name: "jobId", type: "uint256" },
    { name: "deliverable", type: "bytes32" },
    { name: "appeal", type: "bool" },
    { name: "accept", type: "bool" },
    { name: "confidenceBps", type: "uint16" },
    { name: "logChainId", type: "uint256" },
    { name: "decisionLog", type: "address" },
    { name: "decisionId", type: "uint256" },
  ],
} as const;

export const DECISION_DOMAIN = { name: "BrainChain ERC-8183 Evaluator", version: "1", chainId: 8453, verifyingContract: EVALUATOR } as const;
