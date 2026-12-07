import { earnAdapters } from '../adapters';
import { AaveV3Adapter } from './aaveV3';
import { ArcErc4626Adapter } from './arcErc4626';
import { BlendV2Adapter } from './blendV2';
import { JupiterLendAdapter } from './jupiterLend';
import { MorphoAdapter } from './morpho';

/**
 * Registers every shipped adapter once. Boot calls this; tests can call it
 * repeatedly without hitting duplicate-registration errors.
 */
export function registerEarnAdapters(): void {
  for (const chain of ['ethereum', 'base', 'arbitrum'] as const) {
    if (!earnAdapters.get(chain, 'aave-v3')) earnAdapters.register(new AaveV3Adapter(chain));
  }
  for (const chain of ['ethereum', 'base'] as const) {
    if (!earnAdapters.get(chain, 'morpho')) earnAdapters.register(new MorphoAdapter(chain));
  }
  if (!earnAdapters.get('solana', 'jupiter-lend')) earnAdapters.register(new JupiterLendAdapter());
  if (!earnAdapters.get('stellar', 'blend-v2')) earnAdapters.register(new BlendV2Adapter());
  if (!earnAdapters.get('arc', 'arc-erc4626')) earnAdapters.register(new ArcErc4626Adapter());
}

export { AaveV3Adapter, ArcErc4626Adapter, BlendV2Adapter, JupiterLendAdapter, MorphoAdapter };
