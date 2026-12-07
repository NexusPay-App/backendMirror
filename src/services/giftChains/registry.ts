import { chains } from "../../config/chains";
import { getBotConfig } from "../../config/botchain";
import { isUserFundedNetwork } from "../../config/mainnetPayments";
import { getSolanaConfig } from "../../config/solana";
import { getStellarConfig } from "../../config/stellar";
import { getTonConfig } from "../../config/ton";
import { getTokenConfig, type Chain } from "../../config/tokens";
import type { GiftNetwork } from "../../models/gift";
import { GiftError } from "../giftBotEngine";
import { botchainAdapter } from "./botchain";
import type { GiftAdapter, GiftNetworkDescriptor } from "./types";

export const EVM_GIFT_NETWORKS: GiftNetwork[] = [
  "base",
  "arbitrum",
  "ethereum",
  "arc",
];
const TON_GIFT_NETWORKS: GiftNetwork[] = ["ton", "ton-testnet"];
const SOLANA_GIFT_NETWORKS: GiftNetwork[] = ["solana", "solana-testnet"];
const STELLAR_GIFT_NETWORKS: GiftNetwork[] = ["stellar", "stellar-testnet"];

/** Gift network → the network key the underlying transfer services use. */
export function serviceNetworkKey(network: GiftNetwork): "mainnet" | "testnet" {
  return network.endsWith("-testnet") ? "testnet" : "mainnet";
}

/**
 * Resolve the adapter for a gift network. Unknown networks fail with a 400
 * before any chain work; disabled networks are caught by `assertAvailable`
 * with a 503. Non-botchain adapters load lazily so botchain-only deployments
 * and the existing test suite never pull in the EVM/TON/Solana/Stellar stacks.
 */
export async function getGiftAdapter(network: string): Promise<GiftAdapter> {
  if (network === "botchain" || network === "botchain-testnet")
    return botchainAdapter(network);
  if ((EVM_GIFT_NETWORKS as string[]).includes(network))
    return (await import("./evm.js")).evmAdapter(
      network as "base" | "arbitrum" | "ethereum" | "arc",
    );
  if ((TON_GIFT_NETWORKS as string[]).includes(network))
    return (await import("./ton.js")).tonAdapter(
      network as "ton" | "ton-testnet",
    );
  if ((SOLANA_GIFT_NETWORKS as string[]).includes(network))
    return (await import("./solana.js")).solanaAdapter(
      network as "solana" | "solana-testnet",
    );
  if ((STELLAR_GIFT_NETWORKS as string[]).includes(network))
    return (await import("./stellar.js")).stellarAdapter(
      network as "stellar" | "stellar-testnet",
    );
  throw new GiftError(
    "GIFT_NETWORK_UNAVAILABLE",
    "That network does not support gifting.",
    400,
  );
}

function evmDescriptor(network: string): GiftNetworkDescriptor | null {
  if (!isUserFundedNetwork(network)) return null;
  const chain = network as Chain;
  const tokens: GiftNetworkDescriptor["tokens"] = [];
  const usdt = getTokenConfig(chain, "USDT");
  const usdc = getTokenConfig(chain, "USDC");
  // Stable-first: USDT before USDC; the native gas coin is offered as an
  // option (arc's native coin *is* USDC, so it is not repeated).
  if (usdt) tokens.push({ symbol: "USDT", decimals: usdt.decimals });
  if (usdc) tokens.push({ symbol: "USDC", decimals: usdc.decimals });
  if (chain === "arc") {
    if (!tokens.length) return null;
  } else if (isUserFundedNetwork(network)) {
    tokens.push({ symbol: "ETH", decimals: 18 });
  }
  if (!tokens.length) return null;
  tokens[0].default = true;
  return {
    network: network as GiftNetwork,
    family: "evm",
    label: chains[chain].name,
    tokens,
    enabled: true,
  };
}

/**
 * The giftable universe for the create picker: networks whose transfer gate
 * is open, with stable-first token ordering (native is the fallback when no
 * stablecoin exists on the chain).
 */
export async function giftableNetworks(): Promise<GiftNetworkDescriptor[]> {
  const out: GiftNetworkDescriptor[] = [];

  for (const network of ["botchain", "botchain-testnet"] as const) {
    try {
      const config = getBotConfig(network);
      if (config.enabled && config.transfersEnabled && config.tokens.USDT)
        out.push({
          network,
          family: "botchain",
          label: config.name,
          tokens: [{ symbol: "USDT", decimals: 6, default: true }],
          enabled: true,
        });
    } catch {
      // Unconfigured testnet keys simply do not appear.
    }
  }

  for (const network of EVM_GIFT_NETWORKS) {
    try {
      const descriptor = evmDescriptor(network);
      if (descriptor) out.push(descriptor);
    } catch {
      // Missing bundler credentials: the chain stays out of the picker.
    }
  }

  for (const network of TON_GIFT_NETWORKS) {
    try {
      const config = getTonConfig(serviceNetworkKey(network));
      if (config.enabled && config.transfersEnabled)
        out.push({
          network,
          family: "ton",
          label: config.name,
          tokens: [{ symbol: "TON", decimals: 9, default: true }],
          enabled: true,
        });
    } catch {
      /* not configured */
    }
  }

  for (const network of SOLANA_GIFT_NETWORKS) {
    try {
      const config = getSolanaConfig(serviceNetworkKey(network));
      if (config.enabled && config.transfersEnabled) {
        const tokens: GiftNetworkDescriptor["tokens"] = [];
        if (serviceNetworkKey(network) === "mainnet") {
          tokens.push({ symbol: "USDC", decimals: 6 });
          tokens.push({ symbol: "USDT", decimals: 6 });
        }
        tokens.push({ symbol: "SOL", decimals: 9 });
        tokens[0].default = true;
        out.push({
          network,
          family: "solana",
          label: config.name,
          tokens,
          enabled: true,
        });
      }
    } catch {
      /* not configured */
    }
  }

  for (const network of STELLAR_GIFT_NETWORKS) {
    try {
      const config = getStellarConfig(serviceNetworkKey(network));
      // XLM only for now: funding a fresh escrow in a issued asset would need
      // a server-signed trustline step that the transfer service does not do.
      if (config.enabled && config.transfersEnabled)
        out.push({
          network,
          family: "stellar",
          label: config.name,
          tokens: [{ symbol: "XLM", decimals: 7, default: true }],
          enabled: true,
        });
    } catch {
      /* not configured */
    }
  }

  return out;
}
