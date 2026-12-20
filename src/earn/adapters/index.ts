import { earnAdapters } from '../adapters';
import { AaveV3Adapter } from './aaveV3';
import { BlendV2Adapter } from './blendV2';
import { JupiterLendAdapter } from './jupiterLend';

/**
 * Registers every shipped adapter once. Boot calls this; tests can call it
 * repeatedly without hitting duplicate-registration errors.
 */
export function registerEarnAdapters(): void {
  for (const chain of ['base', 'arbitrum'] as const) {
    if (!earnAdapters.get(chain, 'aave-v3')) earnAdapters.register(new AaveV3Adapter(chain));
  }
  if (!earnAdapters.get('solana', 'jupiter-lend')) earnAdapters.register(new JupiterLendAdapter());
  if (!earnAdapters.get('stellar', 'blend-v2')) earnAdapters.register(new BlendV2Adapter());
}

export { AaveV3Adapter, BlendV2Adapter, JupiterLendAdapter };
