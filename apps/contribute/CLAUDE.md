# Contribute app – CLAUDE.md

Contribute's existing Base staking reader uses `NEXT_PUBLIC_STAKING_BASE_SQUID_URL`.
This PR requires no new indexer variables for Contribute; it has no Polygon staking reader.
See [the per-app deployment table](../../docs/base-polygon-squid-cutover.md).


Guidance for working on the **Contribute** app in this repo.

## Purpose

Contribute to Olas: staking, contributions, and profile. Integrates with a **backend API**, **Discord** verification and the **PFP** service. Users connect a wallet, stake, and manage contribution-related data.

## Port

**3003**

## Stack

- **Wallet**: Yes. RainbowKit (over Wagmi). See `pages/_app.tsx` (RainbowKitProvider), `components/Login/config.ts` (connectorsForWallets + custom Binance wallet), `components/Login/`, `components/Staking/`, `components/Profile/`.
- **State**: Redux (`store/`) + Apollo Client for GraphQL where used.
- **Key libs**: `util-functions`, `util-constants`, `ui-theme`, `ui-components`, `feature-service-status-info`, `common-middleware`, `util-ssr`.

## Env / backends

- **Backend**: `NEXT_PUBLIC_BACKEND_URL`
- **PFP**: `NEXT_PUBLIC_PFP_URL`
- **Discord**: `NEXT_PUBLIC_DISCORD_VERIFICATION_ADDRESS`
- RPCs and Wallet Project ID for RainbowKit / WalletConnect.

## Structure

- `pages/` – Next.js routes.
- `components/` – Staking stepper, Profile, Staking details, Login.
- `apolloClient` – GraphQL client if used.
- `store/`, `context/`, hooks in `components/Profile/Staking/hooks.ts`.

## Commands

- Serve: `yarn nx run contribute:serve`
- Build: `yarn nx run contribute:build`
- Test: `yarn nx test contribute`
- Lint: `yarn nx lint contribute`

## Rendering

- `/` and `/leaderboard` render the same tables from one set of static props,
  `common-util/api/leaderboardSnapshot.ts`.
- `/profile/[id]` is static with `fallback: 'blocking'`; non-checksummed addresses redirect to
  the checksummed URL.

## Notes

- Backend and external services are required for full functionality; ensure env vars are set for local runs.
- Staking and profile logic may depend on both chain state and backend data.
