import type { JWK, KeyLike } from 'jose';
import { importJWK } from 'jose';
import api from '../../api';
import config from '../../config';
import fronteggLogger from '../fronteggLogger';

export type PublicKey = KeyLike | Uint8Array;

const REFRESH_COOLDOWN_MS = 30 * 1000;
const INITIAL_FAILURE_DELAY_MS = 1000;
const MAX_FAILURE_DELAY_MS = 30 * 1000;

const logger = fronteggLogger.child({ tag: 'PublicKeyProvider' });

/** Edge runtimes may never resolve a fetch that was started by another request. */
const canShareFetchBetweenRequests = () => !('EdgeRuntime' in globalThis) && !('WebSocketPair' in globalThis);

class PublicKeyProvider {
  private publicKey: PublicKey | undefined;
  private isConfiguredKey = false;
  private nextFetchAt = 0;
  private consecutiveFailures = 0;
  private pendingFetch: Promise<PublicKey> | undefined;

  async get(): Promise<PublicKey> {
    if (this.publicKey !== undefined) {
      return this.publicKey;
    }

    const configuredKey = this.readConfiguredKey();
    if (configuredKey) {
      this.publicKey = await importJWK(configuredKey, configuredKey.alg);
      this.isConfiguredKey = true;
      return this.publicKey;
    }

    return await this.fetchOnce('force-cache');
  }

  /** Returns the last good key when a new one cannot be fetched or is not due yet. */
  async refresh(rejectedKey: PublicKey): Promise<PublicKey> {
    const currentKey = this.publicKey ?? rejectedKey;
    if (this.isConfiguredKey || currentKey !== rejectedKey || !this.canFetch()) {
      return currentKey;
    }

    try {
      return await this.fetchOnce('no-store');
    } catch (e) {
      logger.warn('Failed to refresh public key, keeping the last good key', e);
      return currentKey;
    }
  }

  private readConfiguredKey(): JWK | undefined {
    try {
      return JSON.parse(config.jwtPublicKeyJson ?? '{}');
    } catch (e) {
      return undefined;
    }
  }

  private canFetch(): boolean {
    return this.pendingFetch !== undefined || Date.now() >= this.nextFetchAt;
  }

  private async fetchOnce(cache: RequestCache): Promise<PublicKey> {
    if (!this.canFetch()) {
      throw new Error('Public key is unavailable, waiting before the next fetch');
    }

    if (this.pendingFetch && canShareFetchBetweenRequests()) {
      return await this.pendingFetch;
    }

    this.pendingFetch = this.fetchAndStore(cache).finally(() => {
      this.pendingFetch = undefined;
    });
    return await this.pendingFetch;
  }

  private async fetchAndStore(cache: RequestCache): Promise<PublicKey> {
    logger.info('Going to load public key from frontegg jwks');
    try {
      const jwk = await api.loadPublicKey(cache);
      const publicKey = await importJWK(jwk, jwk.alg);
      const mayBeStale = cache === 'force-cache';

      this.publicKey = publicKey;
      this.consecutiveFailures = 0;
      this.nextFetchAt = mayBeStale ? 0 : Date.now() + REFRESH_COOLDOWN_MS;
      return publicKey;
    } catch (e) {
      this.nextFetchAt = Date.now() + this.getFailureDelay();
      this.consecutiveFailures++;
      throw e;
    }
  }

  private getFailureDelay(): number {
    const delay = Math.min(INITIAL_FAILURE_DELAY_MS * 2 ** this.consecutiveFailures, MAX_FAILURE_DELAY_MS);
    const jitterRatio = 0.5 + Math.random() * 0.5;

    return delay * jitterRatio;
  }
}

export default new PublicKeyProvider();
