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
  private startedFetches = 0;
  private storedFetch = 0;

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

    return await this.fetchOnce({ useCache: true });
  }

  /** Returns the last good key when a new one cannot be fetched or is not due yet. */
  async refresh(rejectedKey: PublicKey): Promise<PublicKey> {
    const currentKey = this.publicKey ?? rejectedKey;
    if (this.isConfiguredKey || currentKey !== rejectedKey || !this.canFetch()) {
      return currentKey;
    }

    return await this.fetchOnce({ useCache: false });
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

  private async fetchOnce({ useCache }: { useCache: boolean }): Promise<PublicKey> {
    if (!this.canFetch()) {
      throw new Error('Public key is unavailable, waiting before the next fetch');
    }

    if (this.pendingFetch && canShareFetchBetweenRequests()) {
      return await this.pendingFetch;
    }

    const currentFetch = this.fetchAndStore(useCache).finally(() => {
      if (this.pendingFetch === currentFetch) {
        this.pendingFetch = undefined;
      }
    });
    this.pendingFetch = currentFetch;
    return await currentFetch;
  }

  private async fetchAndStore(useCache: boolean): Promise<PublicKey> {
    logger.info('Going to load public key from frontegg jwks');
    const fetchNumber = ++this.startedFetches;
    try {
      const jwk = await api.loadPublicKey({ useCache });
      const publicKey = await importJWK(jwk, jwk.alg);
      if (this.publicKey !== undefined && this.isOutdatedFetch(fetchNumber)) {
        return this.publicKey;
      }

      this.publicKey = publicKey;
      this.storedFetch = fetchNumber;
      this.consecutiveFailures = 0;
      this.nextFetchAt = useCache ? 0 : Date.now() + REFRESH_COOLDOWN_MS;
      return publicKey;
    } catch (e) {
      logger.error('Failed to load public key', e);
      if (!this.isOutdatedFetch(fetchNumber)) {
        this.nextFetchAt = Date.now() + this.getFailureDelay();
        this.consecutiveFailures++;
      }
      if (this.publicKey !== undefined) {
        return this.publicKey;
      }
      throw e;
    }
  }

  /** On edge runtimes, a slow fetch can end after a newer one was already stored. */
  private isOutdatedFetch(fetchNumber: number): boolean {
    return fetchNumber < this.storedFetch;
  }

  private getFailureDelay(): number {
    const delay = Math.min(INITIAL_FAILURE_DELAY_MS * 2 ** this.consecutiveFailures, MAX_FAILURE_DELAY_MS);
    const jitterRatio = 0.5 + Math.random() * 0.5;

    return delay * jitterRatio;
  }
}

export default new PublicKeyProvider();
