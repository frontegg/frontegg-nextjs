import { errors, jwtVerify } from 'jose';
import type { JWTVerifyResult } from 'jose/dist/types/types';
import publicKeyProvider from './publicKeyProvider';
import fronteggLogger from '../fronteggLogger';

const logger = fronteggLogger.child({ tag: 'JwtUtils' });

class JwtUtils {
  /** Check this before using a refresh token, which cannot be used again if the new access token is not verified. */
  async hasPublicKey(): Promise<boolean> {
    try {
      await publicKeyProvider.get();
      return true;
    } catch (e) {
      logger.error('Public key is unavailable', e);
      return false;
    }
  }

  /**
   * verify JWT token with current loaded public key from Frontegg services,
   * the key is refreshed once when the signature does not match it
   */
  async verify(jwt: string | Uint8Array): Promise<JWTVerifyResult> {
    const publicKey = await publicKeyProvider.get();
    try {
      return await jwtVerify(jwt, publicKey);
    } catch (e) {
      if (!(e instanceof errors.JWSSignatureVerificationFailed)) {
        throw e;
      }

      const refreshedKey = await publicKeyProvider.refresh(publicKey);
      if (refreshedKey === publicKey) {
        throw e;
      }

      return await jwtVerify(jwt, refreshedKey);
    }
  }
}

export default new JwtUtils();
