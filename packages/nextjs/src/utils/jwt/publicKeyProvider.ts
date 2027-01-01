import type { JWK, KeyLike } from 'jose';
import { importJWK } from 'jose';
import api from '../../api';
import config from '../../config';
import fronteggLogger from '../fronteggLogger';

export interface PublicKey {
  id?: string;
  key: KeyLike | Uint8Array;
}

const KEYS_LIFETIME_MS = 5 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 30 * 1000;
const INITIAL_FAILURE_DELAY_MS = 1000;
const MAX_FAILURE_DELAY_MS = 30 * 1000;

const logger = fronteggLogger.child({ tag: 'PublicKeyProvider' });

/** Edge runtimes may never resolve a fetch that was started by another request. */
const canShareFetchBetweenRequests = () => !('EdgeRuntime' in globalThis) && !('WebSocketPair' in globalThis);

const importPublicKey = async (jwk: JWK): Promise<PublicKey> => ({ id: jwk.kid, key: await importJWK(jwk, jwk.alg) });

class PublicKeyProvider {
  private publicKeys: PublicKey[] | undefined;
  private isConfiguredKey = false;
  private expiresAt = 0;
  private nextFetchAt = 0;
  private consecutiveFailures = 0;
  private pendingFetch: Promise<PublicKey[]> | undefined;
  private startedFetches = 0;
  private storedFetch = 0;

  /** One request reloads expired keys while the others keep using them. */
  async get(): Promise<PublicKey[]> {
    if (this.publicKeys !== undefined && !this.shouldReload()) {
      return this.publicKeys;
    }

    const configuredKey = this.readConfiguredKey();
    if (configuredKey) {
      this.publicKeys = [await importPublicKey(configuredKey)];
      this.isConfiguredKey = true;
      return this.publicKeys;
    }

    return await this.fetchOnce({ useCache: true });
  }

  /** Returns the last good keys when new ones cannot be fetched or are not due yet. */
  async refresh(rejectedKeys: PublicKey[]): Promise<PublicKey[]> {
    const currentKeys = this.publicKeys ?? rejectedKeys;
    if (this.isConfiguredKey || currentKeys !== rejectedKeys || !this.canFetch()) {
      return currentKeys;
    }

    return await this.fetchOnce({ useCache: false });
  }

  private shouldReload(): boolean {
    const isReloading = this.pendingFetch !== undefined && canShareFetchBetweenRequests();
    const isExpired = !this.isConfiguredKey && Date.now() >= this.expiresAt;

    return isExpired && !isReloading && Date.now() >= this.nextFetchAt;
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

  private async fetchOnce({ useCache }: { useCache: boolean }): Promise<PublicKey[]> {
    if (!this.canFetch()) {
      throw new Error('Public keys are unavailable, waiting before the next fetch');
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

  private async fetchAndStore(useCache: boolean): Promise<PublicKey[]> {
    logger.info('Going to load public keys from frontegg jwks');
    const fetchNumber = ++this.startedFetches;
    try {
      const jwks = await api.loadPublicKeys({ useCache });
      const publicKeys = await Promise.all(jwks.map(importPublicKey));
      if (this.publicKeys !== undefined && this.isOutdatedFetch(fetchNumber)) {
        return this.publicKeys;
      }

      this.publicKeys = publicKeys;
      this.expiresAt = Date.now() + KEYS_LIFETIME_MS;
      this.storedFetch = fetchNumber;
      this.consecutiveFailures = 0;
      this.nextFetchAt = useCache ? 0 : Date.now() + REFRESH_COOLDOWN_MS;
      return publicKeys;
    } catch (e) {
      logger.error('Failed to load public keys', e);
      if (!this.isOutdatedFetch(fetchNumber)) {
        this.nextFetchAt = Date.now() + this.getFailureDelay();
        this.consecutiveFailures++;
      }
      if (this.publicKeys !== undefined) {
        return this.publicKeys;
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
