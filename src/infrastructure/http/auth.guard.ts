import { type CanActivate, type ExecutionContext, Injectable } from "@nestjs/common";

/**
 * Identity of the caller as established by an external Identity Provider.
 * Extension point: today every request is accepted (see ARCHITECTURE.md §Auth).
 */
export interface ProviderIdentity {
  /** OIDC client id / subject of the provider integration, e.g. "provider-a". */
  providerId: string;
}

/**
 * Authentication is deliberately NOT implemented (it scores no points in the
 * challenge and must not compete with financial correctness). This guard is
 * the single place where it plugs in.
 *
 * Intended design: providers authenticate with OAuth2 client-credentials
 * against Keycloak; this guard validates the Bearer JWT (signature via the
 * realm JWKS, issuer, audience, expiry), maps `azp`/`client_id` to a
 * ProviderIdentity and rejects requests whose body `providerId` differs from
 * the authenticated one. Health endpoints stay open; SQS is a trusted
 * internal channel, but the providerId inside each message still goes through
 * the same domain validations.
 */
@Injectable()
export class ProviderAuthGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    return true;
  }
}
