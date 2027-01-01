import { decodeProtectedHeader, errors, jwtVerify } from 'jose';
import type { JWTVerifyResult } from 'jose/dist/types/types';
import publicKeyProvider, { type PublicKey } from './publicKeyProvider';

const getKeyId = (jwt: string | Uint8Array): string | undefined => {
  try {
    const token = typeof jwt === 'string' ? jwt : new TextDecoder().decode(jwt);
    return decodeProtectedHeader(token).kid;
  } catch (e) {
    return undefined;
  }
};

/** Returns every key when none has the key id of the token. */
const selectPublicKeys = (publicKeys: PublicKey[], jwt: string | Uint8Array): PublicKey[] => {
  const tokenKeyId = getKeyId(jwt);
  const matchingKeys = publicKeys.filter(({ id }) => tokenKeyId && id === tokenKeyId);

  return matchingKeys.length > 0 ? matchingKeys : publicKeys;
};

class JwtUtils {
  /** Check this before using a refresh token, which cannot be used again if the new access token is not verified. */
  async hasPublicKey(): Promise<boolean> {
    try {
      await publicKeyProvider.get();
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * verify JWT token with current loaded public keys from Frontegg services,
   * the keys are refreshed once when the signature does not match any of them
   */
  async verify(jwt: string | Uint8Array): Promise<JWTVerifyResult> {
    const publicKeys = await publicKeyProvider.get();
    try {
      return await this.verifyWithAnyKey(jwt, publicKeys);
    } catch (e) {
      if (!(e instanceof errors.JWSSignatureVerificationFailed)) {
        throw e;
      }

      const refreshedKeys = await publicKeyProvider.refresh(publicKeys);
      if (refreshedKeys === publicKeys) {
        throw e;
      }

      return await this.verifyWithAnyKey(jwt, refreshedKeys);
    }
  }

  private async verifyWithAnyKey(jwt: string | Uint8Array, publicKeys: PublicKey[]): Promise<JWTVerifyResult> {
    let signatureError: unknown;
    for (const { key } of selectPublicKeys(publicKeys, jwt)) {
      try {
        return await jwtVerify(jwt, key);
      } catch (e) {
        if (!(e instanceof errors.JWSSignatureVerificationFailed)) {
          throw e;
        }
        signatureError = e;
      }
    }

    throw signatureError;
  }
}

export default new JwtUtils();
